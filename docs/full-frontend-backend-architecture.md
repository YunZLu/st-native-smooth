# SillyTavern 三端流式断点续传 — 完整前后端实现与对接方案

> **适用版本**：`st-native-smooth`（前端扩展） + `st-native-smooth-server`（服务端伴侣插件）  
> **对接对象**：远端中转站（`/v2` OpenAI 兼容 + `/v2beta` Gemini 原生）  
> **文档用途**：汇总已落地的完整前后端架构、双轨托管机制与中转站接口契约，供审阅与联调核对。

---

## 一、整体架构与三端职责

本方案将酒馆服务端伴侣插件打造为**「本地统一托管中转站」**，前端负责主聊天标定与 UI 恢复，远端中转站负责上游模型保活与游标续传：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ SillyTavern 前端扩展 (stream-resume-client.js + index.js)                │
│ 1. 拦截 POST /api/backends/chat-completions/generate                    │
│    ├─ 轨道 A（主聊天正文）：带聊天元信息(chatKey/genType) ─► /gen-proxy  │
│    └─ 轨道 B（数据库/记忆/翻译等旁路）：passthroughOnly: true ─► /gen-proxy│
│ 2. 打开/刷新/切换聊天：查 /gen-status + 订阅 /gen-events                  │
│    ├─ 若 running：自动切换暂停键(#mes_stop) + /gen-attach 实时吐字渲染    │
│    └─ 若 completed(savedByServer)：静默补楼                              │
│ 3. 在线原生生成结束：调 /gen-client-saved 校验 epoch 并触发中转站 ACK      │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ (同源 Cookie + CSRF)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ SillyTavern 服务端伴侣插件 (plugins/st-native-smooth-server/stream-resume.js)
│ 1. 轨道 A（主聊天正文）：                                                │
│    - 同 chatKey 单任务互斥（并发返回 409），跨聊天并发                    │
│    - 通过本机环回桥接器 (127.0.0.1:0 + bridgeToken + Origin 拒绝)         │
│      无缝复用 SillyTavern 原生提示词组装与 readSecret() 密钥读取          │
│    - 缓存 rawBodyBytes，负责 /v2 状态机、重连 /resume、精准降级 /v1       │
│    - 断连后唯一接管：withChatFileLock() 原子写 .jsonl + 发 /v2/stream/ack │
│    - pending-gen-jobs.json 持久化（不存明文 Key，重启后 readSecret 恢复） │
│ 2. 轨道 B（passthroughOnly 旁路扩展）：                                  │
│    - 跳过互斥，无限并发，强制走 /v1 后端保活透传                          │
│    - 不进 pending-gen-jobs.json，不广播事件，绝不写 .jsonl                │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ (/v2 或 /v1)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 远端中转站 (如 https://yunzl.qzz.io)                                     │
│ - /v2/chat/completions、/v2beta/{model_path}:streamGenerateContent      │
│ - /v2/stream/capabilities、/v2/stream/resume、/ack、/abort             │
│ - 热内存 + 30 天 / 1 GB 未 ACK 磁盘轮转                                  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 二、前端扩展设计（`st-native-smooth`）

### 1. 设置项（`index.js`）
- `v2StreamResume`（默认 `true`）：启用三端流式断点续传（需中转站支持 `/v2` 协议）。
- `keepAliveGen`（默认 `true`）：后端保持 AI 生成连接（通用单端保活兜底）。
- `v2ExplicitOnly`（默认 `false`）：仅对填写域名启用 `/v2`（开启后留空域名不自动探测 `/v2`，直接走 `/v1` 单端保活）。
- `v2RelayDomains`（默认 `''`）：支持 `/v2` 的中转站域名白名单（逗号分隔）。

### 2. 主聊天正文 vs 旁路扩展识别门禁（`stream-resume-client.js`）
当拦截到 `POST /api/backends/chat-completions/generate`（且非 `dryRun`）时，同时满足以下 **4 道门禁** 才进入**轨道 A（主聊天正文）**，否则全部进入**轨道 B（`passthroughOnly` 纯托管）**：
1. **主生成生命周期**：`GENERATION_STARTED` 置 `lastGenStart.active = true`（`GENERATION_ENDED` / `GENERATION_STOPPED` 置 `false`，兜底窗口 `120s`），且排除 `quiet`、`impersonate`。
2. **独占锁**：当前尚无进行中的主任务 `activeOnlineJob`（防止主生成期间后置扩展抢占）。
3. **非非流式/结构化后台请求**：排除 `parsedBody.json_schema`，以及“主设置开启流式（`stream_openai !== false`）但本次 `parsedBody.stream === false`”的请求。
4. **`CHAT_COMPLETION_PROMPT_READY` 时序与指纹校验**：必须在收到 `CHAT_COMPLETION_PROMPT_READY`（且 `dryRun === false`）后 `30s` 内发出，且 `parsedBody.messages` 长度（误差 `<= 1`）与末尾消息摘要与刚组装好的提示词一致——即使数据库扩展与主聊天使用**同一模型、同一域名且均开 `stream: true`**，也会被准确分流到轨道 B。

### 3. 页面状态同步与刷新实时接管
- **状态获取**：页面初始化与 `CHAT_CHANGED` 时调用 `GET /gen-status?chatKey=...`；常驻 `EventSource('/gen-events')` 监听 `gen_started`、`gen_detached`、`gen_completed`、`gen_aborted`、`gen_error`（使用 `pendingProxyLaunch` 栅栏避免发起端自身竞态重复挂载）。
- **刷新后流式恢复**：`attachToRunningJob()` 调用 `deactivateSendButtons()` 将发送按钮切换为暂停键 `#mes_stop`，连接 `EventSource('/gen-attach?jobId=...')`：
  - `init`：用当前已收全量文本初始化临时气泡（`.st-ns-attach-mes` + `后台续传中...` 徽标）；
  - `delta`：50ms 防抖调用酒馆原生 `messageFormatting()` 实时渲染正文与 `.mes_reasoning` 思考过程；
  - `done`：按 `genType`（`normal` / `regenerate` / `swipe` / `continue`）更新内存 `chat[]`，**就地绑定正式 `mesid` 并移除临时徽标**（不删楼重建、不调用 `/api/chats/save` 二次写盘），随后 `activateSendButtons()` 恢复发送键。
- **主动停止**：点击 `#mes_stop` 时向 `POST /gen-abort` 发送 `jobId` 与 `chatKey`；若当前正处于 `attachedJob` 接管状态，将已收到的快照提交到页面并清除临时徽标与类名。

---

## 三、服务端伴侣插件设计（`st-native-smooth-server`）

### 1. 对外 HTTP 路由（均挂载在 `/api/plugins/st-native-smooth-server`，受酒馆登录态与 CSRF 保护）
| 路由 | 方法 | 作用 |
| :--- | :--- | :--- |
| `/gen-capabilities` | `GET` | 零配额能力探测（未传 `Authorization` 时回退读取 `api_key_custom`） |
| `/gen-proxy` | `POST` | 统一托管入口：轨道 A 走 `/v2` 或 `/v1` 保活；轨道 B（`passthroughOnly`）走 `/v1` 并发保活 |
| `/gen-attach` | `GET` | SSE 实时接管流（从内存环形缓冲发 `init`，再实时推 `delta` 与 `done`） |
| `/gen-status` | `GET` | 按 `chatKey` 返回 `running` 与近期 `completed` 快照（不含 `passthroughOnly`） |
| `/gen-events` | `GET` | 全局 SSE 事件广播（`gen_started`、`gen_detached`、`gen_completed`、`gen_aborted`、`gen_error`、`gen_notice`） |
| `/gen-abort` | `POST` | 中止本地任务并向中转站发 `POST /v2/stream/abort` |
| `/gen-client-saved` | `POST` | 校验 `epoch`（不一致返回 `409 epoch_staled`），置 `clientSaved = true`（不改 `savedByServer`）并触发中转站 `ACK` |

### 2. 本机环回桥接器（零侵入 SillyTavern 核心）
- **安全绑定**：仅监听 `127.0.0.1:0`，每次启动生成随机 `bridgeToken`（路径校验 `/bridge/<token>/<jobId>`），**拒绝任何带 `Origin` 或 `Referer` 头的请求（返回 `403`）**，且不返回任何 CORS 头。
- **工作流**：
  1. 轨道 A 启用 `/v2` 时，伴侣插件临时将转发给 `/api/backends/chat-completions/generate` 的 `custom_url` / `reverse_proxy` 指向本机桥接器；
  2. SillyTavern 原生完成提示词组装、密钥读取（`readSecret`）并向桥接器发起最终请求；
  3. 桥接器原样缓存 **`rawBodyBytes`**，提取鉴权头（Gemini `makersuite` 自动剥离 query 中的 `?key=` 转为 `x-goog-api-key` 请求头），映射 `/v2` 端点后发往远端中转站，并**原样透传 `: keep-alive` 注释帧**。

### 3. 写入权与抗酒馆重启
- **`epoch` 防双写栅栏**：仅当连接在收到完整结束帧（`job.sawDone || streamDoneWritten`）**之前**断开时，才置 `detached = true` 与 `epoch += 1`；在线正常收到 `[DONE]` 后浏览器关闭连接不会误触发服务端写盘。
- **唯一写盘**：`shouldServerSave = !job.passthroughOnly && (job.detached || job.epoch > 0) && !job.savedByServer && (content || reasoning)`，通过 `withChatFileLock()` 持文件锁原子写入 `.jsonl`（支持 `normal`、`regenerate`、`swipe`、`continue`），写完置 `savedByServer = true` 并调用 `/v2/stream/ack`。
- **抗酒馆重启**：`pending-gen-jobs.json` 仅保存恢复所需的 `jobId`、`sessionId`、`mode`、`protocol`、`relayOrigin`、`secretKey`、`secretId`、`userHandle`、`lastSeq`、`chatKey`、`chatFilePath`、`genType`、`baseChatLength`、`content`、`reasoning`（**不落盘明文 API Key**）；重启后 `recoverPendingJobsOnBoot()` 通过 `readSecret()` 取密向中转站 `/v2/stream/resume` 拉回剩余内容并写盘 `ACK`。

---

## 四、与远端中转站的完整接口契约（供中转站 Agent 核对）

### 1. 端点映射
- OpenAI 对话：`/v1/chat/completions` ──► `/v2/chat/completions`
- Gemini 原生流式：`/v1beta/{model_path}:streamGenerateContent` ──► `/v2beta/{model_path}:streamGenerateContent`
- Text Completion（`/v1/completions`）与非流式（`stream: false`）：不走 `/v2`，直接由酒馆后端走 `/v1` 保活。

### 2. 请求头与响应头约定
- **酒馆发往中转站**：
  - `X-Stream-Session-Id: <sessionId>`
  - `X-Stream-Offset: <lastSeq>`（首次 `-1`，重发 `POST` 且 `lastSeq >= 0` 时带 `lastSeq`）
  - 严格保持 `rawBodyBytes` 原样字节与 `Content-Type: application/json`（不 gzip、不二次序列化），确保 `payload_hash` SHA-256 校验一致。
- **中转站返回酒馆**：
  - 能力头：`X-Stream-Resume-Supported: 1`（`404 / 405 / 501` 与关闭时**不带**该头）
  - 协议头：`X-Stream-Protocol: openai | gemini`
  - 状态头：`X-Stream-Status: streaming | completed | aborted | error`
  - SSE 帧：`id: <seq>\n`（从 `0` 递增）及周期性 `: keep-alive\n\n` 心跳。

### 3. 结束判定与异常状态码处理矩阵
| 情况 / 状态码 | 酒馆服务端行为 |
| :--- | :--- |
| **正常结束** | `openai` 认 `data: [DONE]`；`gemini` 认 `finishReason` + `X-Stream-Status != streaming` 或 EOF（不误触发额外 `resume`） |
| **发头前断连 / `HTTP 500`** | **不降级**；携带同 `sessionId` + 缓存的 `rawBodyBytes` 指数退避重发 `POST`（最多 3 次）；3 次仍失败后兜底降级 `/v1` 并推送 `gen_notice` |
| **流中途非结束 EOF 断开** | 自动带 `lastSeq` 调 `GET /v2/stream/resume?session_id=...&offset=...` |
| **`400 invalid_offset`** | 重置 `lastSeq = -1` 按 restart 重新发起 `POST` |
| **`400 stream_required`** | 立即降级 `/v1` 单端保活 |
| **`404 / 405`（缺能力头）或 `501`** | 精准降级回 `/v1` 单端保活（并缓存不支持状态） |
| **`409 session_payload_mismatch`** | 对旧 `sessionId` 发 `abort + ack`，换新 `sessionId` 重新发起 |
| **`410 session_gone` / `409 offset_out_of_range`** | **不降级**；停止重试并清理本地任务，报错透传 |
| **`429 / 502`** | **不降级**；按上游错误透传处理 |
| **`503 too_many_sessions`** | **不降级**；按响应 `retry_after` 等待后重试 |
| **`POST /v2/stream/ack`** | 兼容 `{"ok": true, "deferred": true}` 视为成功不重试 |

---

## 五、已知边界与当前验证状态

1. **已验证结果**：
   - 前端 Chrome 实测（`7 / 7 PASS`）：在线正常生成 + `ACK`、生成中整页 `location.reload()` 恢复、`/gen-attach` 实时吐字与就地绑定 `mesid`、点击 `#mes_stop` 中止并清理徽标、并发 `409` 互斥、分支（`swipe` / `continue` / `regenerate`）接管、无头 `/gen-capabilities` 探测。
   - 旁路纯托管并发实测：浏览器内同时发起 2 个 `passthroughOnly: true` 请求均返回 `200` 且各自独立，不写 `pending-gen-jobs.json`。
   - 注：复跑 `test-stream-resume-e2e.mjs` 时本地降级/安全/断连续传均通过，公网 Mock 部分用例因中转站切换配置返回 `404`/`200`（正式关闭 `mock.enabled` 后属预期行为）。
2. **2 个客观边界**：
   - 若第三方扩展在浏览器**直接 `fetch` 外部中转站 URL**而不经过 `/api/backends/chat-completions/generate`，伴侣插件无法拦截其流量；
   - 若后续新装扩展以不链式调用旧 `window.fetch` 的方式强行覆盖 `window.fetch`，可能导致拦截失效。
