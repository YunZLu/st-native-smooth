# Open Stream-Resume Protocol v2（极简通用流式断点续传微协议）

> **设计目标**：让任何第三方 LLM 中转站（Python / Node.js / Go 等）都能以「外挂中间件」方式，在**不改动现有 `/v1` 接口与业务 JSON 格式**的前提下，用最少的代码接入 SillyTavern 三端流式断点续传。

---

## 1. 协议核心原则（3 个“不侵入”）

1. **不改业务 JSON**：OpenAI / Gemini 等上游返回的 `data: {...}` 内容原封不动透传，不包裹额外 JSON 外壳。
2. **不改原 `/v1` 路由**：新增 `/v2`（或同级前缀）挂载中间件，内部复用原有的鉴权、渠道调度与计费逻辑。
3. **标准 HTTP + 标准 SSE**：仅依赖 2 个自定义请求头、SSE 原生 `id:` 字段、能力探测端点与 3 个固定控制端点。

---

## 2. 最小接入规范（任何中转站只需实现这 6 项）

### 2.1 能力声明（响应头与零成本探测）
- 所有支持本协议的端点（`/v2/*`、`/v2beta/*`）在响应头中返回：
  ```http
  X-Stream-Resume-Supported: 1
  X-Stream-Resume-Version: 2
  ```
- 提供零成本探测端点 **`GET /v2/stream/capabilities`**（需鉴权，不建会话、不调上游、不计费），返回：
  ```json
  { "resume": true, "version": 2, "protocols": ["openai", "gemini"], "heartbeat_seconds": 10, "max_session_bytes": 4194304 }
  ```
> 客户端据此确认中转站支持断点续传；仅当目标端点返回 `404` / `405` / `501` 且缺少 `X-Stream-Resume-Supported` 头时，客户端才自动降级回 `/v1`。

### 2.2 发起流式请求（复用原生请求体 + `POST` 幂等）
- **端点**：`POST /v2/chat/completions`（OpenAI 兼容）；按需可选 `POST /v2beta/{model_path:path}:streamGenerateContent`（Gemini）。
- **请求头**：
  - `X-Stream-Session-Id: <id>`（必填，格式 `^[0-9a-fA-F_-]{8,64}$`）
  - `X-Stream-Offset: -1`（可选，新建会话固定为 `-1` 或省略；重发同一个 `POST` 续传时可传 `>= 0`）
- **中转站行为**：
  1. **上游保活**：独立后台任务消费上游流，**不随**下游 HTTP 断连而中止上游。
  2. **`POST` 幂等重连**：若 `session_id` 已存在且请求体指纹一致，不新建上游请求，直接按 `offset` 重放/续传并带响应头 `X-Stream-Resumed: 1`；若请求体指纹不一致返回 `409`。
  3. **帧序号注入**：在最终输出给客户端的 SSE 每一帧顶部加入原生 `id:` 字段（从 `0` 开始会话级全局递增，抗截断续写/重试不重置）：
     ```text
     id: 0
     data: {"choices":[{"delta":{"content":"你"}}]}

     id: 1
     data: {"choices":[{"delta":{"content":"好"}}]}

     id: 2
     data: [DONE]
     ```
  4. **防网关断连心跳**：无输出间隙每 `10s` 发送一次 SSE 注释帧 `: keep-alive\n\n`（**不递增 `id`**）。

### 2.3 断点续传接口
- **端点**：`GET /v2/stream/resume?session_id=<id>&offset=<last_seq>`
- **鉴权**：仅接受 `Authorization: Bearer <api_key>` Header，校验与创建会话的 Key 一致。
- **行为**（`at-least-once` 语义，客户端按 `id` 去重）：
  1. 会话不存在、已过期或已被 ACK → 返回 **`410 Gone`**（`{"error": {"code": "session_gone", "action": "restart"}}`，**勿用 `404`**）；
  2. `offset` 非法 → `400`；`offset` 越界或因缓冲截断丢失（`< first_seq - 1`）→ `409`（`{"error": {"code": "offset_out_of_range", "action": "restart", "first_seq": <N>}}`）；
  3. 在会话锁内**原子完成**「截取 `seq > offset` 缓冲快照 + 注册实时订阅者」，先补发快照再无缝推实时帧，响应头带 `X-Stream-Protocol: openai|gemini`。

### 2.4 确认清理接口（ACK，释放内存）
- **端点**：`POST /v2/stream/ack`
- **请求体**：`{"session_id": "<id>"}`（校验同 Key 归属，未知会话幂等返回 `200`）
- **行为**：若无其他在线订阅者，立即删除内存与持久化缓存；若仍有其他订阅者收流，标记 `ack_pending = true`，待全部订阅者退出后再删除。未收到 ACK 的已结束会话建议落盘轮转保留（如最长 `30 天`、磁盘上限 `1 GB`），既抗重启又不占内存。

### 2.5 显式中止接口（Stop，节省额度）
- **端点**：`POST /v2/stream/abort`
- **请求体**：`{"session_id": "<id>"}`（校验同 Key 归属，未知会话幂等返回 `200`）
- **行为**：仅在收到此请求（或看门狗超时）时才真正 `abort` 上游模型连接，将状态置为 `aborted` 并通知所有在线订阅者结束。

### 2.6 浏览器跨域（可选，若支持浏览器直连）
- 响应需配置 `Access-Control-Expose-Headers: X-Stream-Resume-Supported, X-Stream-Resume-Version, X-Stream-Protocol, X-Stream-Resumed`。
