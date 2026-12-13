# 中转站流式断点续传改造设计文档（定稿 v2.1）

> 本文档为中转站（`aistudio-api`）改造的最终设计定稿，已根据评审意见完成 v2.1 修订，并与 [relay-agent-handoff.md](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/docs/relay-agent-handoff.md)、[open-stream-resume-protocol.md](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/docs/open-stream-resume-protocol.md)、[plugin-stream-resume-spec.md](file:///data/data/com.termux/files/home/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/docs/plugin-stream-resume-spec.md) 完全对齐。

---

## 1. 改造目标

1. **上游保活**：当客户端（酒馆后端）与中转站之间的 TCP 连接意外断开（浏览器刷新、手机切后台、Tunnel 抖动、Termux 被杀后台）时，中转站 `SessionPump` 脱离请求任务树独立运行，**不中断**与上游模型服务商的连接。
2. **精确断点续传与幂等建连**：支持 `POST` 幂等重发与 `GET /v2/stream/resume` 游标续传，通过同一把 `session.lock` 原子完成「缓冲快照 + 订阅注册」，不漏帧、不重复。
3. **可控真中止与按次计费保护**：由于 AI Studio 按请求次数计费，取消「无订阅者 90 秒自动中止」；仅在收到显式 `POST /v2/stream/abort` 或触发看门狗上限（`600s`）时才断开上游。
4. **零侵入 `/v1` 边界**：`/v1/*` 路由定义、请求/响应契约及 `_fake_stream_response` / `_build_stream_response` 零改动；仅允许 `import` 纯工具函数，所有新能力挂载于 `/v2/*` 与 `/v2beta/*`。

---

## 2. 核心通信协议（独立 `/v2/*` 路由，单进程运行）

> 内部复用 `/v1` 的 `api_keys` 鉴权、账号轮换、渠道调度与计费统计；除 `stream_resume.enabled == false` 及 `X-Mock-Force-Status: 404/405/501` 模拟降级场景外，所有 `/v2`、`/v2beta` 响应均返回：
> ```http
> X-Stream-Resume-Supported: 1
> X-Stream-Resume-Version: 2
> ```
> 若 `stream_resume.enabled == false`（不带能力头）或未配置 `api_keys`（免密模式），`/v2/*` 返回 `501 Not Implemented`。
> 需将 `/v2/`、`/v2beta/` 纳入公共 API CORS 放行列表，并设置 `Access-Control-Expose-Headers: X-Stream-Resume-Supported, X-Stream-Resume-Version, X-Stream-Protocol, X-Stream-Resumed`。

### 2.1 端点总览

| 端点 | 方法 | 说明 |
|---|---|---|
| `/v2/stream/capabilities` | `GET` | 零成本能力探测（需 `api_key`，不建会话、不计费） |
| `/v2/chat/completions` | `POST` | OpenAI 对话流式生成入口（支持幂等重发续传；非流式返回 `400`） |
| `/v2/completions` | `POST` | OpenAI 补全流式生成入口（支持幂等重发续传；非流式返回 `400`） |
| `/v2beta/{model_path:path}:streamGenerateContent` | `POST` | Gemini 原生流式生成入口（强制 SSE 输出；非流式 `:generateContent` 返回 `400`） |
| `/v2/stream/resume` | `GET` | 断点续传：`?session_id=<id>&offset=<last_seq>` |
| `/v2/stream/ack` | `POST` | 确认落盘清理：`{"session_id": "<id>"}`（支持 `ack_pending` 延迟清理） |
| `/v2/stream/abort` | `POST` | 显式中止上游：`{"session_id": "<id>"}` |

> 说明：本仓库实际暴露的流式生成端点即为上述 3 个（`/v2/chat/completions`、`/v2/completions`、`/v2beta/{model_path:path}:streamGenerateContent`），一期不做 Anthropic `/v2/messages`。

### 2.2 请求头与校验规则
- `X-Stream-Session-Id`（必填）：格式 `^[0-9a-fA-F_-]{8,64}$`，缺失或非法返回 `400`。
- `X-Stream-Offset`（可选）：新建为 `-1` 或缺省；非整数或 `< -1` 返回 `400 {"error": {"code": "invalid_offset"}}`。
- **鉴权归属**：`owner_key_hash = sha256(key)`，`hmac.compare_digest` 比对；`web_password` 视为独立 owner；`/v2/stream/*` 控制端点仅接受 `Authorization` Header，不接受 `?key=` 查询参数。

### 2.3 响应帧格式与心跳（复用现网常量）
- 输出 SSE 帧按事件边界注入递增 `id: <seq>`（从 `0` 开始，会话内抗截断续写/换号重试时**绝不重置**）：
  - OpenAI：`[DONE]`、`usage`、`error` 均计入 `seq`；
  - Gemini：所有有效 SSE `data:` 帧（含末尾带 `finishReason` 的帧）及错误帧计入 `seq`，流正常 EOF 结束。
- **防断连心跳**：复用 `infrastructure/utils/stream_keepalive.py`，每 `10.0s` 发送 `: keep-alive\n\n`（不递增 `seq`，不入缓冲）。

### 2.4 `POST` 幂等状态机与 `GET /v2/stream/resume`
- 会话表以 `(owner_key_hash, session_id)` 为键，per-session 锁串行化：
  - **新建**：`session_id` 不存在且 `offset` 为 `-1`/缺省 → 记录 `protocol` 与请求体指纹（body hash），创建独立 `SessionPump`。
  - **重复 `POST` 幂等重连**：`session_id` 已存在 → 若 body 指纹不一致返回 `409 session_payload_mismatch`；一致则复用同一套 `offset` 与 `first_seq` 截断校验（若已截断且 `offset < first_seq - 1` 含 `offset < 0` 均返回 `409`），通过后按 `offset` 重放/续传，并带 `X-Stream-Resumed: 1` 与 `X-Stream-Protocol`。
  - **越权**：`session_id` 属其他 key → 返回 `404`。
  - **失效/过期**：`GET /resume` 遇到不存在、过期或已 ACK 的会话 → 返回 **`410 Gone`**（`{"error": {"code": "session_gone", "action": "restart"}}`），**不返回 `404`**。
  - **截断/越界**：`offset < first_seq - 1` 或 `offset > last_seq` → 返回 `409 {"error": {"code": "offset_out_of_range", "action": "restart", "first_seq": N}}`，绝不静默返回缺洞数据。

### 2.5 确认清理（`ACK`）与显式中止（`abort`）
- **`/v2/stream/ack`**：若 `subscribers` 为空立即删除；若仍有其他订阅者在线，标记 `ack_pending = true`，待全部订阅者退出后删除；未知会话幂等返回 `200 {"ok": true}`。
- **`/v2/stream/abort`**：立即 `cancel()` 上游 `SessionPump`，置 `status = "aborted"` 并向在线订阅者推送结束帧（OpenAI 推 `finish_reason: "stop"` + `[DONE]`，error 推 `error` 帧 + `[DONE]`；Gemini 推终止/错误帧后直接 EOF）；未知会话幂等返回 `200 {"ok": true}`。

---

## 3. 中转站内部会话状态机与资源保护

### 3.1 会话数据结构（单进程内存 `dict`）

```text
StreamSession {
  sessionId: string
  ownerKeyHash: string
  protocol: 'openai' | 'gemini'
  payloadHash: string
  status: 'streaming' | 'completed' | 'aborted' | 'error'
  ackPending: boolean
  truncated: boolean
  firstSeq: number
  lastSeq: number
  frames: Array<{ seq: number, rawEvent: string }>
  totalBytes: number
  subscribers: Set<Queue>
  lock: asyncio.Lock
  pumpTask: asyncio.Task
  createdAt: number
  lastAccessAt: number
  finishedAt: number | null
  errorMessage: string | null
}
```

### 3.2 两级存储、资源阈值与 30 天 / 1 GB 磁盘轮转
- **热内存阶段（仅进行中 + 短期缓冲）**：
  - 同时 `streaming` 上限：**`16`**（超限返回 `503 too_many_sessions`，不排队）；
  - 内存保留会话总数上限：**`128`**；全局内存缓冲上限：**`256 MB`**（按 `owner_key_hash` 限额 `64 MB`）；
  - 单会话缓冲上限（`4 MB`）：触发截断时置 `truncated = true` 并推进 `firstSeq`。
  - 看门狗：`max_session_seconds = 600` + 上游单次读超时；`try/except/finally` 兜底置 `error`。
- **冷落盘与 `ACK` 秒删（抗重启）**：
  - 生成结束（`completed` / `aborted` / `error`）且未收到 `ACK` 时，异步落盘至 `data/stream_sessions/<owner_key_hash>_<session_id>.json` 并释放内存；
  - 收到 `ACK` 且无在线订阅者时，**同步删除内存与磁盘文件**；
  - `GET /v2/stream/resume` 与幂等 `POST` 重连时：先查内存，未命中则回查磁盘缓存文件重放（支持中转站重启后找回）。
- **磁盘日志轮转**：保留最长 **`30 天`**，总目录上限 **`1 GB`**；定时及启动时清理过期文件，超 `1 GB` 按最老时间顺序淘汰。

---

## 4. 模拟服务商测试模式（Mock Provider，零额度消耗）

- **开关与前置拦截**：`mock.enabled` 默认 `false`；开启后，在 `resolve_model_id` / `validate_model_name` / 账号绑定 / `activity_log` **之前**拦截 `model == "mock-stream-resume"` 或 `X-Mock-Stream: 1`。
- **零账号运行**：不依赖 `runtime_state.client`，不触碰账号轮换与错误统计，支持 `X-Mock-Frame-Ms`、`X-Mock-Frames`、`X-Mock-Bytes`。
- **覆盖 9 大场景**：`normal`、`slow-start`、`mid-error-status`、`mid-error-frame`、`long-text`、`resume-after-complete`、`abort-mid`、`offset-gone`、`two-subscribers`。
- **前后端联调异常注入（仅 `mock.enabled == true`）**：
  - `X-Mock-Drop-After-Frames: <N>`：发完第 `N` 帧主动断开下游连接，后台 `SessionPump` 继续跑完；
  - `X-Mock-Drop-Before-Headers: 1`：建好会话后不发响应头直接断连，同 `session_id` 重发 `POST` 时正常续传；
  - `X-Mock-Force-Status: 404|405|501|429|502|503`：强制返回对应状态码（`404/405/501` 不带 `X-Stream-Resume-Supported` 头），同时支持 `/v2/stream/capabilities`；
  - `POST /v2/mock/session-control`：支持 `{"session_id": "<id>", "action": "expire" | "truncate", "first_seq": 20}`，1 秒模拟 `410 Gone` 与 `409 offset_out_of_range`。
