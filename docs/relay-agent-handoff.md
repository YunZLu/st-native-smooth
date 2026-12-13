# 给中转站 Agent（DeepSeek v4.1f）的开发与 Mock 联调文档（定稿 v2.1）

> **使用方式**：本文件已针对评审意见中的 6 项核心架构分叉（Q1–Q6）、P0/P1/P2 设计缺口及 Mock 补全项完成修订（v2.1），可直接全文发给中转站 Agent（DeepSeek v4.1f）作为最终编码与自测依据。

---

## 一、核心约束与零改动边界（必须遵守）

1. **零改动 `/v1/*` 的可执行边界**：
   - `/v1/*`（含 `/v1beta/*`）的**路由定义、请求/响应契约、对外行为**保持零改动，确保线上服务 100% 不受影响。
   - 允许 `routes_stream_v2.py` 原样 `import` `routes_openai.py` 中的纯函数（如 `make_chunk`、`split_text_for_stream`、`gemini_sse_event_to_openai_deltas`、`openai_request_to_gemini`、`_usage_to_openai` 等），但**不允许修改** `_fake_stream_response`、`_build_stream_response` 这两个与 `StreamingResponse` 生命周期耦合的函数；`/v2` 独立实现 `SessionPump`、帧缓冲与下游 fan-out。
2. **新增独立路由前缀与精确镜像范围**：
   - 明确镜像当前 `/v1`（及 `/v1beta`）实际暴露的 **3 个流式生成端点**（`/v1/models`、`countTokens` 等非流式接口除外）：
     - OpenAI 对话格式：`POST /v2/chat/completions`
     - OpenAI 补全格式：`POST /v2/completions`
     - Gemini 原生流式：`POST /v2beta/{model_path:path}:streamGenerateContent`（强制按 SSE 输出，忽略客户端是否漏传 `?alt=sse`）
     - Gemini 非流式（`:generateContent`）：一期不做缓存，若收到请求返回 `400 {"error": {"code": "stream_required"}}`（**不要用 `404`**，避免与探测降级混淆）。
   - **一期不做** Anthropic `/v2/messages`。
   - **一期不做** `stream: false` 缓存（`/v2/chat/completions` 与 `/v2/completions` 收到 `stream: false` 返回 `400 {"error": {"code": "stream_required"}}` 或按普通转发，酒馆侧非流式走本地保活）。
3. **单进程约束与冷落盘抗重启**：
   - 进行中（`streaming`）的会话存放在 `uvicorn` 单进程内存中（不可开多 `workers`）。
   - 生成结束且未收到 `ACK` 的会话**异步落盘**，因此中转站重启后，未取回的已结束会话仍可从磁盘找回（仅正在 `streaming` 中途遭遇中转站重启的会话会失效返回 `410`）。
4. **总开关与免密模式策略**：
   - 当 `stream_resume.enabled == false` 时，`/v2/*` 与 `/v2beta/*` 一律返回 `501 Not Implemented` 且**不带** `X-Stream-Resume-Supported` 能力头；
   - 若中转站未配置 `api_keys`（免密模式），`/v2/*` 与 `/v2beta/*`（含 `/v2/stream/capabilities`）均返回 `501 Not Implemented`。
5. **开放协议能力标识与 CORS**：
   - 除 `stream_resume.enabled == false` 及 `X-Mock-Force-Status: 404/405/501` 模拟降级场景外，所有 `/v2/*`、`/v2beta/*` 响应必须携带响应头：
     ```http
     X-Stream-Resume-Supported: 1
     X-Stream-Resume-Version: 2
     ```
   - 需将 `/v2/`、`/v2beta/` 纳入公共 API CORS 放行列表，并设置：
     ```http
     Access-Control-Expose-Headers: X-Stream-Resume-Supported, X-Stream-Resume-Version, X-Stream-Protocol, X-Stream-Resumed
     ```

---

## 二、零成本能力探测：`GET /v2/stream/capabilities`

- **鉴权**：需有效 `api_key`（免密模式返回 `501`）；**不建会话、不调上游、不计费**。
- **响应（200 JSON）**：
  ```json
  {
    "resume": true,
    "version": 2,
    "protocols": ["openai", "gemini"],
    "heartbeat_seconds": 10,
    "max_session_bytes": 4194304
  }
  ```
- 响应头同样携带 `X-Stream-Resume-Supported: 1` 与 `X-Stream-Resume-Version: 2`。酒馆侧在启用前先探测此端点，避免首次生成探测失败浪费配额。

---

## 三、`/v2` 流式生成、幂等状态机与 `SessionPump` 行为规范

### 1. `POST` 发起与幂等重连状态机（解决断网时未收到响应头的问题）
- **请求头**：
  - `X-Stream-Session-Id: <id>`（必填，格式校验 `^[0-9a-fA-F_-]{8,64}$`，缺失或非法返回 `400`）
  - `X-Stream-Offset: <int>`（可选，新建会话为 `-1` 或不传；非整数或 `< -1` 返回 `400 {"error": {"code": "invalid_offset"}}`）
- **请求指纹（Body Hash）**：新建会话时计算并保存请求体指纹（如 SHA-256）。
- **状态机路由（以 `(owner_key_hash, session_id)` 为复合键，per-session 锁串行化）**：
  1. `session_id` 被其他 `owner_key_hash` 占用 → 返回 `404`（不泄露存在性）。
  2. `session_id` 不存在：
     - `offset` 必须为 `-1` 或缺省（否则 `400`）；
     - 新建会话，记录 `protocol`（`"openai"` 或 `"gemini"`）与请求体指纹，启动独立 `SessionPump`（Mock 判定在此之前拦截，见第五节）。
  3. `session_id` 已存在（同一 `owner_key_hash`）：
     - 先比对请求体指纹，若不一致 → 返回 `409 {"error": {"code": "session_payload_mismatch", "action": "restart"}}`；
     - 若指纹一致（**`POST` 重连路径必须复用 §4.1 同一套 `offset` 与 `first_seq` 截断校验**，若发生过截断且 `offset < first_seq - 1`—含 `offset < 0`—均返回 `409 offset_out_of_range`）：
       - `status == "streaming"`：不新建、不重新生成；`offset < 0`（或缺失）从 `seq 0` 重放并接实时流，`offset >= 0` 从 `seq > offset` 续传并接实时流；均返回 `200` 且附带响应头 `X-Stream-Resumed: 1` 与 `X-Stream-Protocol: openai|gemini`；
       - `status` 为 `completed` / `aborted` / `error`：按 `offset` 重放缓冲帧（越界返回 `409`），附带 `X-Stream-Resumed: 1` 与 `X-Stream-Protocol`。

### 2. 上游保活、锁与看门狗（必须脱离请求任务树）
- **脱离请求任务树**：`SessionPump` 必须通过 `asyncio.create_task()` 创建，并在全局会话注册表持有强引用，**不挂在 Starlette `StreamingResponse` 任务树下**；下游连接仅作为订阅者队列，断开只移除该订阅者，绝不 `cancel()` 上游任务。
- **取消 90 秒无订阅者宽限期**：由于 AI Studio 按次计费，下游全断开后继续让上游自然跑完并缓存结果（仅 `/v2/stream/abort` 或看门狗超时才 `cancel()` 上游）。
- **原子快照 + 订阅（杜绝接缝漏帧）**：`seq` 在帧写入缓冲时于 `session.lock` 内一次性分配；重放/续传时，「截取 `seq > offset` 缓冲快照 + 将新队列加入 `session.subscribers`（若仍为 `streaming`）」**必须在同一把 `session.lock` 临界区内原子完成**，锁外再发送快照并转为消费实时队列。
- **抗截断/换号续写 `seq` 连续**：会话内发生 `generate_with_continuation` 续写或换账号重试时，`seq` **保持会话级全局单调递增，绝不归零重置**。
- **看门狗与异常兜底**：配置 `max_session_seconds`（默认 `600s`）与上游单次读超时；`SessionPump` 外层必须用 `try/except/finally` 包裹，异常或超时将 `status` 置为 `"error"` 并推送错误/终止帧，防止永久卡死在 `streaming`。

### 3. 输出帧层注入 `id: <seq>` 与心跳
- **帧层注入**（从 `0` 开始连续递增）：
  - OpenAI 协议：`[DONE]`、`usage`、`error` 帧均计入 `seq`；
  - Gemini 协议：所有有效 SSE `data:` 帧（含末尾含 `finishReason` 的帧及错误帧）均计入 `seq`，流正常 EOF 即结束，不强求 `[DONE]`。
- **防断连心跳（复用现网常量）**：直接复用 `infrastructure/utils/stream_keepalive.py` 的现网常量 —— 每 `10.0s` 发送 `: keep-alive\n\n`（**不递增 `seq`，不写入缓冲**）。

---

## 四、控制、续传与错误码规范（`Authorization: Bearer <api_key>`）

> **鉴权安全要求**：
> - `owner_key_hash` 使用 `sha256(key)` 十六进制字符串，并通过 `hmac.compare_digest` 比对；
> - `web_password` 视为独立 owner，不可与真实 `api_key` 跨 key 续传；
> - `/v2/stream/*` 控制端点**仅接受 `Authorization` Header**，不接受 `?key=` 查询参数。

### 1. 断点续传：`GET /v2/stream/resume?session_id=<id>&offset=<last_seq>`
- **响应头**：携带 `X-Stream-Resume-Supported: 1`、`X-Stream-Resume-Version: 2`、`X-Stream-Protocol: openai|gemini`。
- **校验与行为**（`at-least-once` 语义，客户端按 `id` 去重）：
  1. `offset` 非整数或 `< -1` → `400 {"error": {"code": "invalid_offset"}}`；
  2. 会话不存在 / 已过期 / 已被 ACK（或属其他 key）→ 返回 **`410 Gone`**，`{"error": {"code": "session_gone", "action": "restart"}}`（**不要返回 `404`**，避免触发客户端降级逻辑）；
  3. 若发生过截断（`offset < session.first_seq - 1`）或 `offset > session.last_seq` → 返回 **`409 Conflict`**，`{"error": {"code": "offset_out_of_range", "action": "restart", "first_seq": <N>}}`（**绝不静默返回缺洞数据**）；
  4. 原子获取 `seq > offset` 快照并按需注册实时订阅者（若 `streaming`）；`completed` / `error` / `aborted` 则补发完毕后直接结束连接。

### 2. 确认清理：`POST /v2/stream/ack`
- **请求体**：`{"session_id": "<id>"}`
- **多订阅者安全清理**：
  - 若当前 `session.subscribers` 为空 → **立即从内存删除**；
  - 若仍有其他订阅者正在收流 → 标记 `ack_pending = true`，待所有订阅者退出（或流结束且订阅者清空）后再删除，避免影响另一端正常收流；
  - 未知或已清理的 `session_id` 统一幂等返回 `200 {"ok": true}`。

### 3. 显式中止：`POST /v2/stream/abort`
- **请求体**：`{"session_id": "<id>"}`
- **行为**：立即 `cancel()` 上游 `SessionPump`，置 `status = "aborted"`，向在线订阅者推送结束帧并停止继续缓冲；未知或已清理的 `session_id` 统一幂等返回 `200 {"ok": true}`。
  - **结束帧协议差异**：OpenAI 协议下 `abort` 推送 `finish_reason: "stop"` + `[DONE]`（`error` 状态则推送 `error` 帧 + `[DONE]`）；Gemini 协议无 `[DONE]`，推送终止/错误帧后正常 EOF。

---

## 五、两级存储、资源阈值与 30 天 / 1 GB 日志轮转策略

采用**「热在内存 + 未 ACK 结束落盘 + 磁盘轮转」**机制，既保证流式零阻塞、不撑爆服务器 RAM，又能真正抗住中转站重启并保留 30 天：

1. **热内存阶段（仅进行中 + 短暂缓冲）**：
   - **同时 `streaming` 会话上限**：`16`。超限直接返回 `503 {"error": {"code": "too_many_sessions", "retry_after": 5}}`（**不排队**）。
   - **内存保留会话上限（含待落盘/刚结束）**：`128`；**全局内存缓冲字节上限**：`256 MB`（支持按 `owner_key_hash` 限额如每 key `64 MB`）。
   - **单会话缓冲上限（`4 MB`）与截断保护**：超出 `4 MB` 时若采用环形淘汰旧帧，必须同步置 `truncated = true` 并递增 `first_seq`；后续任何 `offset < first_seq - 1` 的请求一律返回 `409`，绝不静默丢帧。
2. **冷落盘与 `ACK` 秒删（抗重启）**：
   - 会话进入 `completed` / `aborted` / `error` 且所有在线订阅者退出（或收到结束信号）后，若未收到 `ACK`，**异步序列化落盘**到 `data/stream_sessions/<owner_key_hash>_<session_id>.json`（含 `protocol`、`payload_hash`、`first_seq`、`last_seq`、`truncated`、`frames`、`finished_at`），随后即可从内存释放（或仅留轻量索引）；
   - 收到 `/v2/stream/ack`（且无在线订阅者）时：**内存与磁盘文件一并立即删除**；
   - `GET /v2/stream/resume` 与幂等 `POST` 重连时：先查内存，内存未命中则按 `(owner_key_hash, session_id)` 回查磁盘缓存文件并重放（校验 `owner_key_hash` 与 `offset` 语义完全一致）。
3. **磁盘日志轮转（30 天 + 1 GB 双上限）**：
   - 配置项：`disk_ttl_days = 30`、`disk_max_bytes = 1073741824`（`1 GB`）、`session_dir = "data/stream_sessions"`；
   - 后台定时清理（如每小时一次及启动时执行一次）：
     1. 超过 **`30 天`**（按 `finished_at` 或文件 `mtime`）的会话文件直接删除；
     2. 目录总占用超过 **`1 GB`** 时，按最老时间（FIFO/LRU）依次删除早期文件，直到总占用低于 `1 GB`。

---

## 六、模拟服务商测试模式（Mock Provider，零额度消耗）

### 1. 触发与隔离约束（必须遵守）
- **配置开关**：新增 `mock.enabled` 配置（默认 `false`，联调环境开启；关闭时忽略 Mock 触发）。
- **前置拦截**：当 `mock.enabled == true` 且（请求体 `model == "mock-stream-resume"` 或请求头 `X-Mock-Stream: 1`）时，必须在 `resolve_model_id`、`validate_model_name`、`_bind_attempt_account` 及 `activity_log` **之前**直接拦截进入 Mock 生成器。
- **零账号与零污染**：Mock 路径不得依赖 `runtime_state.client`（零账号环境可运行），不得触碰账号轮换、`record_error`、usage 统计；若写入 `activity_log`，必须标记 `mock = true` 且与真实调用隔离。
- **可调参数请求头**：支持 `X-Mock-Frame-Ms`（帧间隔毫秒）、`X-Mock-Frames`（总帧数）、`X-Mock-Bytes`（总字节数），方便测试不同节奏。

### 2. 需支持的测试场景（通过 `X-Mock-Scenario` 控制）
1. `normal`（默认慢速流）：每 `250ms` 吐 1 个中文短句（约 40~60 帧，12~15 秒），标准 OpenAI SSE + `[DONE]`（及 Gemini 对应格式）。
2. `slow-start`（长思考延迟）：建连后等待 `35s` 再吐字，检验 `10s` `: keep-alive\n\n` 心跳穿透。
3. `mid-error-status`（建连阶段报错）：发响应头前直接返回 HTTP `502`，检验建会话失败路径。
4. `mid-error-frame`（流式半途报错）：正常发 10 帧后注入 SSE `{"error": ...}` 帧并置 `status = "error"`，检验错误帧入缓冲与续传返回。
5. `long-text`（长文本压力）：快速输出约 `20 KB` 文本，检验缓冲与 `offset` 重放去重。
6. `resume-after-complete`（完成后重放）：快速完成并保留，断开 `30s` 后调用 `resume?offset=0` 验证全量逐字节一致、无洞无重。
7. `abort-mid`（中途停止）：生成中途调用 `/v2/stream/abort`，验证上游 cancel、状态置 `aborted`、`resume` 可取已生成部分、重复 `abort` 幂等返回 `200`。
8. `offset-gone`（截断/越界保护）：人为或通过小上限推高 `first_seq` 后，`resume?offset=0` 必须返回 `409` + `first_seq`。
9. `two-subscribers`（多订阅与 ACK 竞态）：两个连接同时订阅同一会话，验证均无漏帧；一端发 `ACK` 后另一端继续收完不中断，全部退出后会话清理。

### 3. 前后端联调异常注入能力（仅 `mock.enabled == true` 生效）
为了无需拔网线、无需等待 24 小时或灌满 `4 MB` 即可自动化测试酒馆前后端的边界容错，请补充以下 4 项轻量异常注入能力：
1. **半途主动断连**：请求头 `X-Mock-Drop-After-Frames: <N>`。发完第 `N` 帧后主动切断当前 SSE/TCP 连接（不发 `[DONE]`，ASGI 下可通过生成器抛异常断流），但后台 `SessionPump` **继续跑完**剩余帧，供酒馆后端验证自动 `/v2/stream/resume` 续传。
2. **发头前断连（测 `POST` 幂等）**：请求头 `X-Mock-Drop-Before-Headers: 1`。首次 `POST` 建好会话并启动 `SessionPump` 后，**不发任何响应头直接关闭连接**（FastAPI/ASGI 下可通过自定义 ASGI 响应直接 `return`，允许 `uvicorn` 记录一条未发送响应告警）；当酒馆后端携带同一 `session_id` 重发 `POST` 时正常吐流并返回 `X-Stream-Resumed: 1`。
3. **强制状态码（测降级与不降级边界）**：请求头 `X-Mock-Force-Status: 404 | 405 | 501 | 429 | 502 | 503`（`/v2/chat/completions` 与 `/v2/stream/capabilities` 均支持）。返回 `404/405/501` 时**不带** `X-Stream-Resume-Supported` 头；返回 `503` 时带 `{"error": {"code": "too_many_sessions", "retry_after": 5}}`。
4. **会话过期与截断控制接口**：`POST /v2/mock/session-control`（仅 `mock.enabled == true` 挂载，需 `api_key` 鉴权）：
   - 请求体：`{"session_id": "<id>", "action": "expire" | "truncate", "first_seq": 20}`
   - `expire`：立即抹除该会话，使下次 `resume` 立即返回 `410 Gone`；
   - `truncate`：将 `first_seq` 推进至指定值并置 `truncated = true`，使 `resume?offset=0` 立即返回 `409 offset_out_of_range`。

---

## 七、交付后请反馈给我们的信息

中转站 Agent 开发与自测完成后，请提供：
1. 新增路由与文件路径清单（确认 `/v1/*` 路由契约与 `_fake_stream_response` 等未被修改）；
2. 对照 `/v1`（及 `/v1beta`）实际流式端点一一镜像出的全部 `/v2` / `/v2beta` 入口列表，以及逐个入口的 Mock 断连续传测试结果；
3. Mock 模式的触发方式、`mock.enabled` 开关及各场景参数说明；
4. 会话状态机实现说明（`SessionPump` 脱离请求任务树方式、`session.lock` 粒度、看门狗与异常/超时置 `error` 逻辑）；
5. 配置项与默认值清单（`stream_resume.enabled`、`disk_ttl_days`、`disk_max_bytes`、`session_dir`、`max_session_bytes`、`max_streaming`、`max_retained`、`max_total_bytes`、`heartbeat_seconds`、`max_session_seconds`、`mock.enabled`）；
6. 实测数据：单会话 `4 MB` 满载 RSS 增量、多会话并发内存曲线、`resume` 从 `0` 重放 `20 KB` 耗时，以及 `curl` 实测各核心场景日志。
