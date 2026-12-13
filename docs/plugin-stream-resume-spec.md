# SillyTavern 插件断点续传与会话接管实施方案（v2.3）

> 本文档为前端扩展 [index.js](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/index.js) 与服务端伴侣插件 [index.js](file:///data/data/com.termux/files/home/SillyTavern/plugins/st-native-smooth-server/index.js) 的最终工程实施方案，已与中转站 Agent（DeepSeek v4.1f）完成接口契约逐条核对与公网实测对齐（`https://yunzl.qzz.io`），并与 [relay-stream-resume-spec.md](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/docs/relay-stream-resume-spec.md) 及 [open-stream-resume-protocol.md](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/docs/open-stream-resume-protocol.md) 保持一致。

---

## 1. 整体架构与核心思路

### 1.1 三端数据流总览

```text
[酒馆前端扩展] <--- SSE / Fetch ---> [酒馆服务端插件 + 桥接器] <--- SSE(id:seq) + /v2 ---> [中转站] <---> [模型服务商]
 UI渲染 / 控制                       缓冲 / lastSeq记账 / 写盘 / 抗重启                  上游长连接保活 / 30天轮转
```

### 1.2 不改 SillyTavern 核心源码的「本地环回桥接」与安全隔离

为了**一行不改 SillyTavern 原生 `src/` 源码**，同时 100% 复用酒馆原生的提示词拼接、世界书（Lore）、`custom_include_body`、`readSecret()` 密钥读取与格式转换，服务端插件分为两层：
- **前端交互路由**（`/api/plugins/st-native-smooth-server/gen-*`）：挂载在 SillyTavern Express 主路由下，**受酒馆原生的登录态与 CSRF 中间件保护**，供前端扩展调用。
- **内部环回桥接器（Loopback Relay Bridge）**：在 `init()` 时启动一个纯本机 `http.Server`，专门接收 SillyTavern 原生 `chat-completions.js` 内部 `fetch` 发出的上游请求（绕开登录 Cookie/CSRF 拦截）。

#### 环回桥接器 4 重安全加固（防本机越权与 DNS Rebinding）
1. **严格绑定 `127.0.0.1:0`**：绝不监听 `0.0.0.0`，只使用本机随机空闲端口（随 `exit()` 关闭）。
2. **内存随机鉴权令牌（`bridgeToken`）**：启动时生成 32 字节随机 `bridgeToken`，桥接 URL 为 `http://127.0.0.1:<port>/bridge/<bridgeToken>/<jobId>`，令牌仅驻留酒馆服务端内存，校验失败直接 `403`。
3. **拒绝浏览器跨源请求**：检查请求头，**凡携带 `Origin` 或 `Referer` 头的一律直接返回 `403 Forbidden`**（彻底封死 DNS Rebinding 攻击）。
4. **零 CORS 头**：桥接器不返回任何 `Access-Control-*` 响应头。

#### 请求改道与原样捕获流程
1. 支持 `/v2` 的生成任务通过 `/gen-proxy` 发起时，伴侣插件临时将转发给原生 `/api/backends/chat-completions/generate` 的 `custom_url`（或 `reverse_proxy`）替换为 `http://127.0.0.1:<port>/bridge/<bridgeToken>/<jobId>`。
2. 桥接器读取 SillyTavern 发出的**原始未压缩请求体字节 `rawBodyBytes`**（**禁止 gzip、禁止重新序列化 JSON**，保证 `payload_hash` SHA-256 指纹 100% 一致）和 `Authorization` 头。
3. 桥接器将 `/v1/chat/completions` 映射为 `/v2/chat/completions`、`/v1beta/...:streamGenerateContent` 映射为 `/v2beta/...:streamGenerateContent`（`/v1/completions` 不映射 `/v2`，直接走单端保活），注入 `X-Stream-Session-Id`（重连时按条件注入 `X-Stream-Offset`）与需要透传的测试头（如 `X-Mock-*`），再向真正的中转站发起长连接。
4. **原样透传 `: keep-alive` 注释帧**：桥接器向 SillyTavern 原生层转发 SSE 时，**必须保留并原样透传 `: keep-alive\n\n` 注释帧**，防止 SillyTavern 原生超时中断。

---

## 2. 已拍板的核心规则与竞态防护

### 2.1 写入权路线（路线 A）与 `epoch` 栅栏防双写
- **为什么需要 `epoch` 栅栏**：防止“浏览器刚好重连”与“后端刚接管写盘”同时触发，导致同一轮回复在 `.jsonl` 写入两条。
- **机制**：
  - 任务创建时 `epoch = 0`，随任务元数据同步给发起端浏览器。
  - 一旦发生前端断连（`detached = true`）、酒馆重启恢复、或后端准备接管写盘，后端立即在内存及 `pending-gen-jobs.json` 执行 `epoch++`。
  - **在线未断连时**：前端原生 `Generate()` 正常渲染并在保存前/保存后调用 `/gen-client-saved`（携带 `jobId` 与 `epoch`）。后端校验 `epoch` 仍一致才允许清理账本并向中转站发 `ACK`；若 `epoch` 已变更（返回 `409 epoch_staled`），说明后端已接管，**前端立即放弃写入与保存，由后端独占写盘**。
  - **断线 / 刷新 / 重启后**：写入权唯一归属酒馆后端，原子写入 `.jsonl` 并向中转站发 `POST /v2/stream/ack`；重连前端仅做流式气泡渲染与内存 `chat[]` 对齐，**绝不再调用 `/api/chats/save`**。

### 2.2 多设备同步与同聊天单任务互斥
- **旁观实时同步**：A 设备发起生成后，后端通过 `/gen-events` 广播 `gen_started`。B 设备打开同一聊天（`chatKey` 相同）时，自动把发送按钮切为停止按钮（`#mes_stop`），并挂载 `/gen-attach` 实时观看流式吐字。
- **`/gen-attach` 消费桥接器本地缓冲（单上游订阅）**：`lastSeq` 统一由**桥接器（服务端插件）**记账（前端无法从 ST 解析器拿到 `id:`）。`/gen-attach` 直接回放桥接器自己的环形缓冲 + 实时增量尾巴，**绝不向中转站开第二个 `/v2/stream/resume` 订阅**，从而彻底避开多订阅者与延迟 ACK 复杂度；仅当桥接器自己的上游连接断开或酒馆重启时，才由桥接器向中转站调 `/v2/stream/resume`。
- **并发拦截（`409 Conflict`）**：同一 `chatKey` 同时只允许 1 个 `running` 主任务，另一端绕过 UI 强行发起新请求时返回 `409 Conflict`。
- **串行 Swipe / Regenerate**：上一条结束或主动停止后，再对同楼层发起 `swipe` / `regenerate`（含更换 Lore/预设），分配新 `jobId` 与 `sessionId` 正常执行。

### 2.3 假流式、非流式（`stream: false`）与保底不断连
- **假流式 / 抗截断（`stream: true`）**：走 `/v2` 帧层游标续传，完全兼容。
- **关闭流式（`stream: false`）或中转站不支持 `/v2`**：自动走**酒馆后端单端保活**（独立 `AbortController` 不断开上游，确保浏览器刷新/切后台不中断生成，收完后由后端原子写盘）。

### 2.4 数据安全核心防护
1. **严格过滤非主聊天请求**：`quiet`、`impersonate`、`jsonSchema`、`dryRun` 及未关联主聊天的第三方请求直接放行原生路径，不入账本、不写 `.jsonl`。
2. **组合定位坐标**：`jobId`（`extra.st_ns_job_id`）+ `chatKey` + `genType`（`normal` / `swipe` / `continue` / `regenerate`）+ `baseChatLength`。
3. **文件锁与原子写盘**：按 `chatFilePath` 建立异步互斥队列 `withChatFileLock()`，逐行校验 JSONL 合法性与第 0 行元数据头后 `.tmp -> rename` 原子替换。

---

## 3. 服务端伴侣插件详细设计（`st-native-smooth-server`）

### 3.1 新增路由（挂载在 `/api/plugins/st-native-smooth-server`）

| 路由 | 方法 | 职责说明 |
| :--- | :--- | :--- |
| `/gen-capabilities` | `GET` | 零配额探测指定中转站 `GET /v2/stream/capabilities` 并缓存结果 |
| `/gen-proxy` | `POST` | 主聊天生成入口：互斥校验 → 分配 `jobId`/`sessionId`/`epoch=0` → 走 `/v2` 桥接或 `/v1` 单端保活 → 透传 SSE 并由桥接器记账 `lastSeq` 与累积内容 |
| `/gen-attach` | `GET` (SSE) | 重连/多设备订阅：回放桥接器本地缓冲并无缝接上实时增量 chunk（不另开中转站订阅） |
| `/gen-status` | `GET` | 按 `chatKey` 返回当前 `running` 任务（含 `epoch`、`lastSeq`）及近期后端已落盘任务 |
| `/gen-events` | `GET` (SSE) | 全局事件广播：`snapshot`、`gen_started`、`gen_detached`、`gen_completed`、`gen_aborted`、`gen_error` |
| `/gen-abort` | `POST` | 中止本地连接与重试循环，并调用中转站 `POST /v2/stream/abort`（幂等 `200`） |
| `/gen-client-saved` | `POST` | 在线前端保存前/后校验 `epoch` 并确认落盘：未过期则清账本并发 `POST /v2/stream/ack`；过期则返回 `409 epoch_staled` |

### 3.2 协议状态码、结束判定与精准降级边界

1. **按 `X-Stream-Protocol` 分叉判定正常结束**：
   - **`openai`**：收到 `data: [DONE]`（或 `X-Stream-Status: completed|aborted|error`）才算正常结束；未收到即 EOF 触发 `resume`。
   - **`gemini`**：无 `[DONE]`，当最后一帧包含非空 `finishReason`（或收到 `X-Stream-Status: completed|aborted|error`）后正常 EOF 即算结束；无 `finishReason` 且状态未完结的 EOF 才触发 `resume`。
   - **`resume` 返回 `200` 且 body 为空**：结合 `X-Stream-Status: completed|aborted|error` 直接视为已取完结束，不重试；仅当 `X-Stream-Status: streaming` 时才继续等待/重试。
2. **零成本探测与精准降级**：
   - 仅当 `/v2` 或 `/capabilities` 返回 **`501`（无条件降级，不看能力头）**，或 **`404 / 405` 且缺少 `X-Stream-Resume-Supported`**，或 **`400 stream_required`** 时，降级回 `/v1` 单端保活并按场景缓存探测结果。
3. **发头前断连 / `500` 幂等重发 `POST`**：
   - 遇到发头前断连或 Cloudflare 返回 `HTTP 500`（不带能力头）时，**不降级**，用同一 `X-Stream-Session-Id` 与缓存的 `rawBodyBytes` 原样重发 `POST`（指数退避最多 **3 次**）：
     - 若本地 `lastSeq >= 0`（已收到过帧），重发 `POST` 携带 `X-Stream-Offset: <lastSeq>`；若返回 `400 invalid_offset`（说明首次请求未建好会话），重置 `lastSeq = -1` 按 restart 重新发送；
     - 若 **3 次重发仍失败**，降级回 `/v1` 单端保活重试一次，并向前端推送明确可见的降级告警提示。
4. **其他错误码精确处置**：
   - **`409 session_payload_mismatch`**：说明请求体已变更，先对旧 `sessionId` 发 `abort` + `ack` 清理，再生成**新 `sessionId`** 重新发起。
   - **`409 offset_out_of_range` / `410 session_gone`**：不降级，停止重试，清理本地账本并向前端广播错误。
   - **`503 too_many_sessions`**：不降级，按响应体 `retry_after`（或 `Retry-After` 头，默认 `5s`）等待后再重试（最多 2 次），**绝不立即撞墙重试**。
   - **`429 / 502`**：不降级，直接按上游错误透传前端。
5. **ACK 幂等与 `deferred` 处理**：
   - 收到 `200 {"ok": true}` 或 `200 {"ok": true, "deferred": true}` 均视为 ACK 成功，不再重试；网络错误导致失败时指数退避重试。

### 3.3 `pending-gen-jobs.json` 抗重启设计

- **存储字段**：`jobId`, `sessionId`, `epoch`, `protocol`（`openai` / `gemini`）, `relayOrigin`, `relayResumePath`, `relayAckPath`, `relayAbortPath`, `secretKey`, `secretId`, `userHandle`, `lastSeq`, `content`, `reasoning`, `chatKey`, `chatFilePath`, `genType`, `baseChatLength`, `model`, `charName`, `status`, `detached`, `createdAt`, `updatedAt`。
- **安全取密与恢复**：绝不落盘明文 API Key；酒馆重启后读取 `userHandle + secretKey + secretId`，调用内置 `readSecret()` 实时取密，按 `protocol` 恢复向中转站调用 `GET /v2/stream/resume?session_id=...&offset=<lastSeq>`，拉回完整回复后原子写盘 `.jsonl` 并 `ACK`。

---

## 4. 前端扩展详细设计（`st-native-smooth`）

1. **主聊天请求劫持**：拦截 `/api/backends/chat-completions/generate`，放行 `quiet` / `impersonate` / `jsonSchema` / `dryRun`，仅接管主聊天生成走 `/gen-proxy` 并记录初始 `epoch`。
2. **在线保存同步与 `epoch` 校验**：原生 `Generate()` 结束准备保存时，先校验/通知 `/gen-client-saved`；若返回 `409 epoch_staled`，放弃前端保存，交由后端独占写盘并同步刷新 UI。
3. **停止按钮同步**：点击 `#mes_stop` 时同步调 `/gen-abort`（确保中转站立即中止上游）；收到并发 `409` 时弹窗提示并自动切换停止按钮 + 挂载 `/gen-attach`。
4. **刷新重连无缝过渡**：加载及 `CHAT_CHANGED` 时查 `/gen-status` 并订阅 `/gen-events`；`running` 任务挂 `/gen-attach` 用 `messageFormatting()` 防抖渲染 Markdown 与 `<think>` 折叠，结束后**就地绑定正式 `mesid`**，不删楼重建、不二次写盘。
5. **透传测试头支持**：开发/联调模式下允许桥接器透传 `X-Mock-*` 请求头至中转站，便于自动化测试。

---

## 5. Mock 联调矩阵（基于 `https://yunzl.qzz.io`）

| 验证场景 | 触发方式 | 预期结果 |
| :--- | :--- | :--- |
| 发头前断连 → 同 ID 幂等续传 | `X-Mock-Drop-Before-Headers: 1` | 遭遇 CF `500` 后自动原样重发 `POST`（`X-Stream-Resumed: 1`），前端完整吐字 |
| 中途断流 → 游标续传 | `X-Mock-Drop-After-Frames: 4` + `X-Mock-Frames: 10` | 桥接器带 `lastSeq` 自动调 `/resume`，无感知接回剩余帧 |
| 精准降级 | `X-Mock-Force-Status: 501` | 无条件降级回 `/v1` 单端保活 |
| 临时错误不降级 | `X-Mock-Force-Status: 429 / 502 / 503` | 不降级；`503` 按 `retry_after` 等待后重试 |
| 会话过期 `410` 清理 | `POST /v2/mock/session-control {"action":"expire"}` | 停止重试，清理 `pending-gen-jobs.json` 并提示 |
| 缓冲越界 `409` | `POST /v2/mock/session-control {"action":"truncate","first_seq":20}` | 停止无效重试并清理任务 |
| 网页刷新续吐 & `epoch` 防双写 | 慢速 Mock 中刷新页面 | 自动变停止按钮、`/gen-attach` 实时续吐、`.jsonl` 仅写入 1 条 |
| 酒馆重启跨时找回 | 慢速 Mock 中重启 ST Node 进程 | 启动后自动读 `pending-gen-jobs.json` 拉回完整回复并落盘、发 `ACK` |
