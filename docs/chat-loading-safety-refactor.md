# st-native-smooth 聊天加载与保存安全改造方案

- **文档版本**：v0.7（讨论稿）
- **日期**：2026-12-15
- **状态**：待评审（未开始写代码）
- **适用仓库**：`YunZLu/st-native-smooth`（前端 `main`、后端 `server`）
- **相关文档**：`docs/full-frontend-backend-architecture.md`、`docs/plugin-stream-resume-spec.md`

---

## 1. 背景与问题

### 1.1 事故回顾（2026-12-15）

64MB 的《斗破苍穹》聊天文件被 5 条尾楼片段覆盖，直接原因：

1. 前端尾楼缓存把 5 条消息的残片当作 `/api/chats/get` 的响应交给调用方；
2. 测试脚本拿到残片后用 `force: true` 写回；
3. 后端守卫以 `if (force !== true)` 为总开关，`force: true` 跳过了全部保护规则。

### 1.2 根因

- **读优化污染了写路径**：尾楼秒开的实现方式是把 5 条假消息放进酒馆的 `chat[]`，打破了“内存中的 `chat[]` == 磁盘完整内容”这一根本不变式。之后所有保存锁、尾片探测、楼层指纹、兜底重载都是为这个假数组打补丁。
- **安全依赖启发式与前端锁**：`X-ST-NS-Chat-Rev = mtimeMs:size` 是弱版本号；`force: true` 可跳过；`chat[]` 是否被锁依赖前端标志位；启发式无法区分“旧全量覆盖”与“合法删楼”。
- **两个写入者**：酒馆 `/api/chats/save` 与插件 `/gen-finalize-message`、`recoverPendingJobsOnBoot` 各自直接写盘，插件直写不经过酒馆 `backupChat`、integrity 校验。

### 1.3 现存其它问题

- 后台全量加载完成后走 `chatEl.innerHTML = ''` + `printMessages()`，酒馆 `scrollChatToBottom({ waitForFrame: true })` 导致至少一帧 `scrollTop = 0`，表现为闪屏/跳顶。
- 尾楼复用判定用 `cachedTotal` 与最后一条指纹，缓存总数过期时会误判为“尾楼变了”而整屏重绘。
- 向上补楼被 `pendingFullLoad` / `__stNsChatSyncing` 阻塞，大聊天 1 楼 / 1.5s，补楼很慢。

---

## 2. 目标与非目标

### 2.1 目标

1. **保留全部功能**：尾楼秒开、无感加载、向上滚动补楼、断点续传与定稿、跨端 `chat_persisted` 同步、开机恢复。
2. **安全性不低于酒馆原生，且更强**：任何写入都不能覆盖比它新的磁盘版本；任何写入前都有快照。
3. **无感加载**：全量到达时不闪屏、不跳顶；用户上滑浏览时，上方楼层在锚定下补齐，视野保持不动；慢网预览期上滑时通过服务端按段取历史即时显示文字层（v0.5）。
4. **可理解**：保存机制可以用一句话说明，并沉淀为 `docs/chat-save-mechanism.md`。
5. **视频/背景一致性与性能（v0.4）**：静止帧与续播进度/文件严格一致；启动前统一判定静止帧来源；消除 resize/预热/模糊填充的性能浪费。
6. **总开关全覆盖与零操作更新（v0.4）**：`enabled=false` 管住全部优化/增强/UI（安全守卫常开）；更新插件无需用户清理任何缓存。
7. **冲突不丢数据（v0.5 / v0.6 确认）**：409 `stale_base` 时纯尾部追加自动合并重试；改楼/删楼/分支等旧楼层修改冲突不自动猜测，弹出确认框由用户选择“刷新楼层”（取磁盘最新，保留输入框草稿）或“新建副本聊天”（把本地版本另存为新聊天文件并自动切换过去），另有“取消”留在当前页；原聊天磁盘版本全程不被覆盖。

### 2.2 非目标

- 不修改酒馆核心代码（`public/script.js` 等）。
- 不改变酒馆聊天文件格式（JSONL、header + 消息）。
- 不承诺“内容级正确性”（内容构建 bug 由测试与快照兜底），也不处理磁盘硬件故障。

---

## 3. 硬不变量（设计核心）

| 编号 | 不变量 | 保障手段 |
|---|---|---|
| I1 | 酒馆内存中的 `chat[]` 永远是磁盘的完整内容；尾楼预览只存在于 DOM，不进 `chat[]` | 展示层预览，不再返回截断的 `/api/chats/get` 响应 |
| I2 | 每一次写聊天文件都必须声明“基于哪个磁盘版本”，版本用文件内容 sha256 表示 | `X-ST-NS-Chat-Base` / `baseHash`，服务端 CAS 复验 |
| I3 | 任何写入前，旧文件必须落一份快照到酒馆 backups 目录 | 统一提交函数 `commitChatFile` |
| I4 | 后端改聊天文件只有一条代码路径 | `chat-store.js` 的 `commitChatFile`；酒馆原生保存经中间件走同一套 CAS |
| I5 | 读优化与写安全解耦 | 预览层只碰 DOM；CAS 只碰写路径 |

---

## 4. 总体方案

### 4.1 读侧：展示层预览（替代尾楼假数组）

```
打开/切换聊天
   │
   ├─ 检测到酒馆发出 POST /api/chats/get（当前激活聊天）
   │     ├─ 立即从尾楼缓存（IDB / localStorage / 服务端 /chat-tail）取尾楼消息或 DOM 快照
   │     ├─ 在 #chat 画出预览节点（.mes[data-st-ns-chat-preview="1"]），隐藏 chat-load 遮罩
   │     ├─ 用缓存里的 totalCount 立即为 [0, tailStart) 铺设 Tier 0 占位节点（真实楼层号，非 .mes）
   │     ├─ 预览节点禁用交互（编辑/删除/swipe/分支按钮不可点），显示“同步中”提示并锁发送
   │     ├─ 预览期用户上滑：对进入视口的占位按段调用 /chat-range 取历史，渲染 Tier 1P 文字层（4.4）
   │     └─ 酒馆的请求原样放行（origFetch），返回完整 64MB 响应，chat[] 始终真实完整
   │
   ├─ 酒馆 getChatResult → printMessages 渲染真实尾楼（只渲染 chat_truncation 楼）
   │     └─ 插件在 CHAT_CHANGED 同一任务内完成：
   │           1) 校验预览节点与真实尾楼是否一致：一致则复用节点（只校准 mesid/楼层号），不一致则从首个差异楼层局部更新
   │           2) 删除多余预览节点
   │           3) 为 [0, firstRealMesid) 分帧铺设 Tier 0 占位节点（非 .mes，带真实楼层号），不再用 showMoreMessages 回填；随后按帧预算把视口附近占位升级到 Tier 1/Tier 2
   │           4) 恢复用户滚动锚点（上滑阅读时视野不动）
   │           5) 派发后续事件（数据库等第三方同步），settle 后再校验一次滚动锚点
   │           6) 升级批次结束防抖派发 MORE_MESSAGES_LOADED，让前端助手等挂载新 iframe
   │
   └─ 加载完成后解锁发送；baseHash 表写入本次全量读取的 baseHash
```

要点：

- 预览层是**纯展示**：任何时刻 `chat[]` 都是完整数据；预览节点不响应操作；保存锁只做界面提示，不承担安全职责。
- 预览数据源与尾楼缓存一致，现有 `applyLastChatPreviewEarly`（启动首屏 DOM 快照注入）与尾楼缓存合并为统一机制。
- 预览来源的 header 只用于展示，**永远不产生可写 baseHash**。
- 预览期铺的 Tier 0 占位、Tier 1P 文字层与全量后的 Tier 0/1/2 使用**同一套节点模型与调度器**：全量到达后只是数据源从“缓存 + `/chat-range`”切换为内存 `chat[]`，节点原地升级，用户看到的是连续的阅读体验，不会在某个时刻整屏换掉（详见 4.4 与 6.3）。

### 4.2 写侧：版本哈希 CAS + 单一提交入口

**新增 `plugins/st-native-smooth-server/chat-store.js`：**

- `getChatBaseHash(filePath)`：按 `mtimeMs + size` 缓存文件内容 sha256；文件变化自动重算；写入后直接更新缓存。
- `commitChatFile(filePath, { baseHash, buildContent, snapshotDir })`：
  1. 按文件加进程内互斥锁（Promise 队列）；
  2. 复验磁盘当前 hash == `baseHash`，不等返回 `{ ok: false, code: 'stale_base', diskBase, diskMsgCount }`；
  3. `buildContent()` 生成新内容；
  4. 写临时文件；
  5. 把旧文件快照写入酒馆 backups 目录（命名沿用酒馆 `chat_<sanitized>_<hash8>_<YYYYMMDD-HHmmss>.jsonl`，每聊天保留上限，可配置）；
  6. `rename` 原子替换；
  7. 更新 hash 缓存；
  8. 返回 `{ ok: true, newBaseHash, msgCount }`。

**`index.js` 改动：**

- `fastChatGetMiddleware`：全量 `/api/chats/get` 与 `/api/chats/group/get` 响应头增加 `X-ST-NS-Chat-Base`；保留 `X-ST-NS-Chat-Rev` 兼容。
- `/chat-tail` 与前端合成响应：**不带 baseHash**，可加 `X-ST-NS-Preview-Only: 1`。
- `chatSaveCliffGuardMiddleware`：
  - 校验 `X-ST-NS-Chat-Base`（`force: true` 也必须带）；
  - base == 磁盘 hash → 放行写入；
  - base 缺失或不等 → 把传入 `chat` 按酒馆格式序列化算 hash：等于磁盘 → 200 幂等成功；否则 409 `{ error: 'stale_base', message, diskBase, diskMsgCount }`；
  - 成功响应头回传新 baseHash；
  - 现有规则 1a/1b/2（尾片/断崖/integrity）保留为第二道防线。
- `chat_persisted` 广播载荷增加 `baseHash`、`msgCount`。

**`stream-resume.js` 改动：**

- `/gen-finalize-message`：请求体增加 `baseHash`；磁盘 hash 不符返回 409 `stale_base`；写入改走 `commitChatFile`（含写前快照）；移除 `forceAfterReload` 盲写，冲突时由前端重载取新 base 后重试（依赖 jobId 去重，不会重复写入）；响应头与广播回传新 baseHash。
- `recoverPendingJobsOnBoot`：读取磁盘 hash 作为 base，走 `commitChatFile`（写前快照 + 复验），不再裸写。
- `computeChatFileRev` 保留兼容，新逻辑统一用内容 hash。

### 4.3 前端 baseHash 表与保存包装

- 新增 `__stNsChatBaseMap`：key 与现有 `__stNsChatRevMap` 一致（`char:<avatar>:<file>`、`groupFile:<id>`），值为 `{ baseHash, msgCount }`。
- 写入时机：后台全量加载（worker 回传 `X-ST-NS-Chat-Base`）、安全重载、保存响应、原生 `/api/chats/get` 与群聊 get 响应、`chat_persisted` 事件；删除/导入聊天时清空。
- 保存包装：所有保存（含 `force: true`）附加 `X-ST-NS-Chat-Base`；加载中无 base 时不附加（界面锁 + 后端拒绝双保险）。
- 409 处理：
  - `stale_base`：按 4.5 节矩阵处理——纯尾部追加自动合并重试一次；改楼/删楼/分支/swipe 等冲突不自动合并，弹出确认框由用户选择“新建副本聊天”（另存新文件并自动切换）或“刷新楼层”（取磁盘最新），或“取消”留在当前页；
  - 其余 409（`cliff_truncation_guard` / `integrity_loss_guard`）保留现有 toast 提示。
- `stream-resume-client.js`（以手机运行版 f3b09483 为基线合并）：`finalizePendingRawJob` 携带 `baseHash`；409 时重载取新 base 重试；成功后更新 baseMap。

### 4.4 慢网预览期：服务端按段取历史（v0.5 新增）

**目标**：全量 `/api/chats/get` 尚未返回期间（慢网/大文件可能持续数秒到数十秒），用户一进来就能看到尾楼与真实楼层号；上滑时不必等全量，按段从服务端取回用户要看的楼层，以文字层显示；全量到达后再由内存 `chat[]` 升级为完整 `.mes`。

**数据源与节点**：
- 预览基准 base `H0` 来自 `/chat-tail` / 尾楼缓存（与全量 get 的 `X-ST-NS-Chat-Base` 同一算法：文件内容 sha256）；
- `totalCount` 来自尾楼缓存，已知 → 立即为 `[0, tailStart)` 铺设 Tier 0 占位（真实 mesid，非 `.mes`，无网络）；
- 用户滚动使未取段进入视口 → 前端把视口范围（± 半屏余量，按 20 楼对齐）合并成段请求；
- 响应内容渲染为 **Tier 1P 预览文字层**（复用占位节点，`data-st-ns-tier="1p"`）：真实楼层号 + 角色名 + 纯文本（去 HTML/脚本，≤2000 字），不生成 `.mes`、不跑酒馆 `messageFormatting`、不挂 iframe/图片/表格，按钮不可交互；
- 全量到达后：可见区及视口下方按 6.3 节升级为 Tier 2 真 `.mes`（`updateMessageElement(chat[i])`），真 `.mes` 出现即 supersede 同 mesid 的占位/Tier 1P 节点；未取到的区间直接用内存 `chat[]` 补占位，不再走网络。

**后端接口 `POST /api/plugins/st-native-smooth-server/chat-range`**（只读）：
- 请求体：`{ avatar_url, file_name, start, end, slim }`（群聊用 `group_id` + `file_name`，沿用 `resolveSafeChatFilePath` / `resolveSafeGroupChatFilePath` 校验）；`start/end` 为 0 基楼层号、闭区间，单次上限 50 楼，超限截断并在响应头标明实际范围。
- 响应（v0.6 确认默认 `slim=1`）：`application/json` `{ ok: true, baseHash, start, end, totalCount, messages: [{ mes, name, is_user, send_date, swipe_id }] }`——只返回 Tier 1P 文字层需要的字段，服务端对目标 20 行做 `JSON.parse` 后裁剪（消息含多 swipe / 大 `extra` 时能显著省流量）；`slim=0` 或 `raw=1` 时返回 `application/x-ndjson` 原始 JSONL 行（与磁盘逐字节一致，供测试/一致性校验/调试）。两种模式响应头都带 `X-ST-NS-Chat-Base: <sha256>`、`X-ST-NS-Total-Count`、`X-ST-NS-Range-Start`、`X-ST-NS-Range-End`；`Cache-Control: no-store`（loopback 可加 `no-transform`）；不返回 header（避免 20MB 巨型 header 传输）。
- 行偏移索引缓存（后端内存 LRU，按 `path + mtimeMs + size` 失效）：`{ baseHash, offsets: [每行起始字节偏移], totalCount }`。构建方式为一次顺序读文件记录 `\n` 位置（64MB/659 行约 0.2~0.5s，内存约 8B×行数）；**与 `/chat-tail` 为统计 `totalCount` 做的全量扫描合并**，同一遍扫描顺带记录偏移，不额外读盘。命中索引后取 `[start,end]` 只需 `read(offsets[start+1], offsets[end+2] - offsets[start+1])`，只读目标段字节；尾楼附近的段在索引未建好时可先走反向扫描快路径（沿用 `readChatHeadAndTailRawJson` 的反向扩窗思路）。
- 一致性：`X-ST-NS-Chat-Base` 必须与预览基准 `H0` 相同才被前端采纳；文件在两次请求之间被写入（定稿/其他设备/另一标签页）→ hash 变化 → 前端丢弃已取预览段并作废在途请求，等全量 get 或重新取尾楼后按新 base 重来；索引随 mtime/size 失效自动重建。
- 安全：只读、无写能力；登录校验 + 路径校验与 `/chat-tail` 相同；单次响应大小上限（如 8MB，超限返回 413 并让前端缩小段重试）。

**前端取段调度（v0.6 确认按此建议实现）**：
- 仅在预览期（`pendingFullLoad` 且全量未到）启用；全量到达立即停止并作废在途请求；
- 默认**按需取**：视口范围 ± 半屏余量，按 20 楼对齐，单次 20 楼（服务端上限 50 楼），并发 ≤2；
- **空闲预取**：预览稳定后（约 600ms 无滚动、非触摸/输入/生成中）预取尾楼上方 1 段（20 楼），让最常见的“小幅上滑”零等待；**不做从尾楼向上逐段全量预取**；
- `AbortController` 在切换聊天 / 全量到达 / 滚动远离时取消；
- 内存 LRU 预览缓存（`mesid → 解析后的消息对象`，上限约 16MB 或 200 楼，按聊天/base 隔离），滚动回头不再请求；
- 请求失败 / 接口不存在（旧后端）→ 静默降级为只显示 Tier 0 占位（“历史消息加载中…”），不影响全量加载；
- 预览缓存永不写入 `chat[]`，不产生可写 baseHash，不触发保存。

**取舍说明（对应用户最初设想）**：
- “一进来看到尾楼、楼层号都知道” → 尾楼缓存 + `totalCount` 立即给出，已满足；
- “加载数据时从缓存开始慢慢加载上面楼层直到全部加载完” → 全量到达后由内存 `chat[]` 一次补齐全部楼层（不重复走网络）；预览期上滑则由 `/chat-range` 按需补齐用户真正在看的楼层。**不做“从尾楼向上逐段自动预取整篇聊天”**：那会把同一份 64MB 内容在慢网下再传一遍、与全量 get 抢带宽，按需取更划算（仅空闲时预取尾楼上方 1 段）；
- 预览期只做文字层（Tier 1P）不做真 `.mes`：避免 JS-Slash-Runner 等扩展在 `chat[]` 尚未完整时挂载 iframe / 重复挂载；全量到达后可见区立即升级完整内容。

### 4.5 409 冲突处理与“冲突副本”（v0.5 新增，v0.6 确认交互）

`stale_base` 的含义：页面保存时携带的 base `H` 与磁盘当前内容 hash `D` 不同，说明**自本页读取后，磁盘已被其他写入者改过**（另一设备、另一标签页、断点续传定稿、开机恢复等）。此时传入的 `chat[]` 基于旧版本 `H`，不能直接覆盖 `D`。

处理矩阵：

| 本地相对 base `H` 的变化 | 判定 | 处理 |
|---|---|---|
| 无变化（传入内容 hash == 磁盘 `D`） | 幂等 | 200 成功，不写盘，更新 baseMap 为 `D` |
| 仅尾部追加（前 `baseMsgCount` 楼与 base 一致，只多了末尾新消息） | 无歧义 | 重新拉取磁盘最新版本 `D`（新 base），校验本地未改旧楼层前缀 → 把本地新增的尾部消息接在 `D` 后面 → 用新 base 重试一次保存；重复消息按 jobId / 内容指纹去重 |
| 改楼 / 删楼 / 分支 / swipe 等修改了旧楼层（含“既改旧楼又追加”） | 有歧义 | **不自动合并**：弹出确认框（见下），由用户选择“新建副本聊天”或“刷新楼层”；原聊天文件 `D` 一字不动 |

**为什么改楼/删楼/分支不自动合并**：本地与磁盘都动了旧楼层时，机器无法判断用户意图。例：本页读到 659 楼，另一设备把第 100 楼改了一句话写盘；本页删了第 300 楼后保存。若把“删 300”应用到磁盘版本：磁盘第 300 楼可能已被另一设备改成别的内容，删掉的是别人刚写的消息；若放弃本地删除：用户的修改被静默丢弃。改楼（以谁为准）、swipe/分支（`swipes` 数组与 `swipe_id` 被两边分别修改）同理。**自动猜 = 悄悄丢一边的数据**，所以默认不猜也不丢——让用户选。

**冲突确认弹窗（v0.6 用户确认：三按钮）**：
- **触发**：保存返回 409 `stale_base` 且本地相对 base 存在旧楼层修改（非纯尾部追加）时弹出；纯尾部追加仍自动合并（静默重试 + 轻提示），内容与磁盘一致直接幂等 200。
- **文案**：标题“聊天已在其他地方更新”；正文说明“磁盘版本已被其他设备/标签页/定稿更新（磁盘 N 楼，你的本地版本 M 楼），你的本地修改（改楼/删楼/分支等）无法自动合并，请选择：”；可附简单差异摘要（磁盘 +N 楼 / 本地改 M 楼删 K 楼，能算则显示）。
- **三个按钮**：
  1. **新建副本聊天**：把本地完整版本另存为新的聊天文件；创建成功后**自动切换到该副本继续聊**（调用 `openCharacterChat(fileName)`，与酒馆 `branchChat` 自动打开新分支一致），本地内容原样保留，可继续编辑/生成。
  2. **刷新楼层**：重新从服务端读取磁盘最新版本并**局部刷新**当前聊天（`__stNsReloadCurrentChatFromServer` 的 diff 更新，不整页刷新），放弃本地修改；**不做静默本地备份**（用户明确选择丢弃），但**保留输入框里未发送的草稿文字**。
  3. **取消**：关闭弹窗留在当前页，不保存、不刷新；保存仍会被 409 拦截（再次保存会再次弹窗），用户可先手动复制需要的内容；当前 DOM 与滚动位置保持不变。
- 弹窗期间保持保存/发送锁；“刷新楼层”只读，“新建副本”只写新文件，原聊天磁盘文件全程不被覆盖。

**冲突副本（另存为新聊天文件）实现**：
- 后端“创建模式”：`/api/chats/save` 在目标文件**不存在**时无需 baseHash 即可创建（或新增插件接口 `/chats/create-copy` 统一走 `commitChatFile` 创建模式）；目标已存在 → 409 `file_exists`，**绝不覆盖**；写入使用独占创建（`wx` / tmp + link），原子落盘；路径校验限定在当前用户的角色 chats 目录内。
- 副本文件格式与酒馆完全一致：`chat[0]` header 复制本地版本，`chat_metadata.integrity` **生成新 UUID**（文件身份唯一），`chat_metadata.main_chat` 设为原聊天名（对齐酒馆 Branch 元数据），其余 metadata 保留；消息为本地 `chat[1..]` 原样；命名（v0.6 用户确认）：`原名 - 冲突副本 #N - YYYYMMDD-HHmmss`（如 `斗破苍穹 - 冲突副本 #1 - 20261215-2202`，`#N` 按已有副本自动去重），返回 `{ fileName, baseHash }`。
- 前端：创建成功后更新 `__stNsChatBaseMap` 与尾楼缓存键（新文件独立缓存），并**自动切换到副本**（`openCharacterChat(fileName)`）；不向其他标签页广播切换原聊天（原聊天文件未变）；副本是独立聊天，扩展（记忆/前端助手/数据库）按聊天文件隔离，不污染原聊天。
- 设置：`conflictDialog`（默认开，v0.6）：非追加冲突弹窗三选一；关闭时退化为 toast 提示“聊天已在别处更新，请刷新重载”并保留输入框草稿（不自动建副本、不覆盖磁盘）。
- **不适用于定稿冲突**：`/gen-finalize-message` 409 表示 AI 回复尚未写入，应重载取新 base 后按 jobId 去重重试（上下文已变则丢弃并提示），不走“另存副本”弹窗，否则副本里会多出一条原聊天没有的回复。

### 4.6 竞品做法参考（v0.6 新增）

| 产品 / 类别 | 分支 / 多版本做法 | 冲突 / 并发处理 | 对本方案的启示 |
|---|---|---|---|
| **ChatGPT**（2025-09 上线 Branch Conversations） | 任意消息菜单“在新聊天中分支”→ 新建一个对话，保留该节点之前的全部上下文；分支独立、互不影响，顶部有分支切换器 | 云端单一权威版本，无本地多端并发写合并 | 分叉 = **新建一条对话**，不合并回原对话；用户对“新副本”心智成熟 |
| **LibreChat**（开源自托管） | Forking Chats：从任意消息向上/向下复制成新对话，**原对话不受影响**；另有 Resumable Streams（刷新/断线后继续生成） | 服务端单一版本 | “复制为新对话、原对话不动”是自托管 AI 聊天主流语义；fork 与断点续传可并存 |
| **SillyTavern 原生** | `Branch`（`bookmarks.js` 的 `createBranch`/`branchChat`）：快照存为新文件 `原名 - Branch #N`，metadata `main_chat` 指向原名，**创建后自动打开**；`Checkpoint` 新建聊天文件但不跳转 | 仅 integrity 校验 400 + 手动输入 OVERWRITE；无并发 CAS | 冲突副本沿用 `main_chat` 元数据、`#N` 序号命名与“创建后自动打开副本”，与酒馆原生习惯一致 |
| **云端 AI 聊天**（Claude / Gemini / Character.AI 等） | 多为“编辑消息/重新生成 = 同对话内版本切换”或另开新对话，不做跨分支内容合并 | 服务端权威 + 实时同步（last-write-wins），冲突被服务端吞掉 | 没有“自动合并两个分叉”的先例；合并只在“纯尾部追加”这种无歧义场景才安全 |
| **本地同步 / 笔记**（Syncthing / Nextcloud / OneDrive 等） | 检测到两端都改过时生成 `conflict copy` / `conflicted copy` 文件，保留两份 | 不做内容级自动合并 | 与“冲突副本”思路一致：检测到分叉先保留两份，让用户决定 |

结论：竞品中没有一家自动合并“改楼/删楼/分支”；分叉统一“新建聊天文件/新对话，原文件不动”；冲突兜底要么 last-write-wins（会丢数据），要么保留副本。本方案的“纯尾部追加自动合并 + 其他冲突弹窗让用户选刷新或建副本 + 副本自动打开”符合竞品实践，且比 LWW 更安全。

---

## 5. 关键流程时序

### 5.1 打开聊天（正常）

1. 前端 fetch 拦截到 `POST /api/chats/get`（ST 的 `getChat`）。
2. 取尾楼缓存 → 画预览 DOM → 隐藏加载遮罩 → 输入锁定提示。
3. `origFetch` 发出真实请求 → 后端零拷贝返回全量 + `X-ST-NS-Chat-Base: H1`。
4. 前端收到响应，写入 baseMap；在交给 ST 前记录滚动锚点并临时关闭 `power_user.auto_scroll_chat_to_bottom`。
5. ST 解析、`getChatResult`、`printMessages` 渲染真实尾楼。
6. CHAT_CHANGED 同一任务内：复用/修正预览节点 → 为历史楼层铺设 Tier 0 占位（锚定）→ 按帧预算升级视口附近楼层 → 恢复滚动 → 恢复 `auto_scroll_chat_to_bottom`。
7. 解锁发送，显示“就绪”。

### 5.2 保存（任意来源）

1. 前端从 baseMap 取 `H`，带 `X-ST-NS-Chat-Base: H` 调 `/api/chats/save`。
2. 后端中间件取磁盘 hash `D`：
   - `H == D` → 放行，酒馆 `trySaveChat` 写盘（自带节流备份），响应带新 hash `H'`；
   - `H != D` → 序列化传入内容算 hash：等于 `D` → 200 幂等；否则 409 `stale_base`。
3. 前端更新 baseMap 为 `H'`。

### 5.3 断点续传定稿

1. 前端 `finalizePendingRawJob` 取当前 baseHash `H`，调 `/gen-finalize-message`。
2. 后端比对磁盘 hash：不符 409 `stale_base`；符合则 `commitChatFile`（锁、复验、快照、rename）。
3. 响应头回传新 hash，前端更新 baseMap 与本地缓存，`triggerSafeReload` 按 diff 局部更新 DOM。

### 5.4 开机恢复

`recoverPendingJobsOnBoot` 读盘 hash 为 base → 构建内容 → `commitChatFile`（写前快照）。若磁盘在恢复前被改动导致 hash 变化，复验失败则跳过并记录日志，不覆盖。

---

## 6. 无感加载细节（含“用户上滑”场景）

### 6.1 闪屏/跳顶的三个来源与对策

| 来源 | 现状 | 对策 |
|---|---|---|
| 全量到达时 `chatEl.innerHTML=''` + `printMessages()` | 清空后至少一帧 `scrollTop=0`，随后 rAF 滚到底 | 不再整屏清空；复用/局部更新 DOM；临时关闭 `auto_scroll_chat_to_bottom` 接管滚动 |
| `__stNsReloadCurrentChatFromServer` 无条件整屏重绘 | 定稿/409/对账都闪 | 改为 diff 局部更新（`redisplayChat({startIndex})` 或节点复用）+ 锚点恢复 |
| `cachedTotal` 过期导致误判尾楼变化 | 整屏重绘 | 复用判定改为逐条比对已渲染尾楼消息内容指纹 |

### 6.2 用户上滑时的处理

- **锚点模型**：在每次 DOM 变更（替换/前置插入/局部重绘）前记录：`scrollTop`、`scrollHeight`、视野顶部第一条消息的 `mesid` 及其相对视野顶部的偏移；变更后同步恢复：
  - 若变更前在底部附近：保持贴底；
  - 否则：`scrollTop += (newScrollHeight - prevScrollHeight)` 或按锚点消息偏移对齐；
  - 在 `#chat` 上禁用浏览器原生 `overflow-anchor`，统一走手动锚定，避免双重补偿。
- **预览阶段上滑（v0.5 修订）**：预览期尾楼缓存已带 `totalCount`，因此 `[0, tailStart)` 立刻以 Tier 0 占位存在（真实楼层号，滚动条长度从第一帧起准确）；用户上滑使占位进入视口时，前端按段调用 `/chat-range`（4.4 节）取回历史并原地渲染为 Tier 1P 文字层（真实楼层号 + 纯文本，禁用交互），锚定不变；文件在期间被别处改写导致 base 不一致时丢弃预览上层内容，等全量 get 到达后以真 `.mes` 为准。全量到达后按 6.3 节把可见区升级为 Tier 2，视野保持不动。
- **全量到达后上滑**：历史楼层已全部以 Tier 0 占位存在（不再需要“向上插入/补楼”），上滑时只做原地升级（Tier 0→1→2），每次高度变化同帧锚定；用户正在惯性滚动时**只升级视口内及以下楼层**，视口上方楼层等滚动停止 120ms 后再升级，避免与动量对抗：
  - 触摸/惯性滚动中不暂停滚动，也不做“插入式补楼”，只有升级带来的高度变化才触发同帧锚定补偿；
  - 若用户滑到顶且未在滚动，则继续把视口附近占位升级到 Tier 2；
  - 仅在脚本批量改动（铺占位/升级/预览替换）期间临时给 `#chat` 加 `overflow-anchor: none`，结束后恢复原生锚定兜底。
- **尾楼与磁盘不一致时**（另一设备/定稿写入了新楼层）：预览尾楼可能是旧内容，真实数据到达后从首个差异楼层更新 DOM；若用户锚定的消息已不存在，退化为保持相对滚动位置并给出轻提示。

### 6.3 占位铺设与升级节奏（v0.3 修订）

- 全量到达后（CHAT_CHANGED 同一任务或紧随其后的首帧）为 `[0, firstRealMesid)` 铺设 Tier 0 占位节点：常规聊天一次铺完（658 楼约 650 个轻节点，分帧 ≤8ms），超大聊天（>5000 楼）按每帧 500 个分块，先铺靠近当前视口的区段再向外扩展；
- 占位数据来自内存 `chat[]`，不发网络请求；
- 铺完后视口附近（约 1.5 屏）的占位按帧预算升级到 Tier 1（纯文本），滚动停止 120ms 后把可见楼层升级到 Tier 2（`updateMessageElement` 原生渲染）；
- 旧的 `smartTruncationCount`（25 楼）不再是“DOM 中必须存在的完整楼层数”，而是“空闲时预热升级到 Tier 2 的楼层预算”，避免开机就为 25 个 100KB 长楼做全量渲染。
- **预览期（v0.5）**：`[0, tailStart)` 的 Tier 0 占位在全量到达前就用 `totalCount` 铺好（数据来自缓存元信息，不读 `chat[]`）；占位升级到 Tier 1P 的来源是 `/chat-range` 按段返回的原始 JSONL 行，只升级视口附近（± 半屏，按 20 楼对齐），并发 ≤2，LRU 预览缓存按 `mesid` 命中；全量到达后 Tier 1P 与占位由内存 `chat[]` 的 Tier 2 真 `.mes` 原地 supersede，预览缓存整体丢弃。占位铺设与升级共用同一帧预算调度器与锚点原语（`__stNsAnchor`），预览期不产生 `MORE_MESSAGES_LOADED`（没有真 `.mes`）。

### 6.4 快速上滑与离屏渲染优化（v0.2 新增）

现状是“预加载 + 离屏不渲染”：`style.css` 对已测量楼层启用 `content-visibility: auto` + 实测 `contain-intrinsic-size`，离屏 iframe 冻结动画；上滑到距顶 480px 时 `maybeAutoLoadOlder()` 一次 `showMoreMessages(15)` 插入 15 条完整 DOM。快速上滑时出现空白与“不知道在第几层”，原因有四个：

1. **离屏跳过就是空白盒子**：`content-visibility: auto` 跳过的楼层不绘制任何内容，楼层号（`.mesIDDisplay`）也在消息 DOM 内，快速滑过时只看到一片空白。
2. **批量插入完整 DOM**：一次插入 15 条完整楼层（含图片、表格、前端助手 iframe）在主线程同步构建并触发布局，产生长任务，掉帧/白屏。
3. **滚动中插入不锚定**：`onChatTouchStart` / `onScroll` 会清掉锚点，插入上方楼层后内容被顶走，用户丢失位置。
4. **楼层号不一致 + 无独立指示**：预览阶段显示 `#0..#4`，全量后重编号为 `#653..#657`；没有独立于内容的“当前楼层”指示器。

**改造方案：三层渐进渲染 + 占位楼层 + 快速滑动文字层 + 楼层指示器（v0.3 修订）**

> v0.3 关键修订：**未升级的楼层不再伪装成 `.mes`**，而是用独立占位节点 `div.st-ns-floor-skel[data-st-ns-mesid]` 表示（理由见 6.5 冲突 C1）。占位节点不参与酒馆 `showMoreMessages` / `getFirstDisplayedMessageId` / `redisplayChat` 的 `.mes` 计数，升级到 Tier 2 时才由酒馆原生 `updateMessageElement()` 生成真 `.mes` 并替换占位节点。

| 层级 | 节点形态 | 内容 | 何时显示 |
|---|---|---|---|
| Tier 0 占位 | `div.st-ns-floor-skel`（**非 `.mes`**） | 真实楼层号 + 角色名 + 纯文本前 2~3 行（≤200 字），无图片/iframe/表格/富 HTML | 全量到达后立即为所有未渲染历史楼层铺设（不参与 `content-visibility`） |
| Tier 1 文字 | 同上（占位节点内替换为长文本） | 完整纯文本（去除 HTML/脚本，≤2000 字），纯字符串操作，不跑正则/`messageFormatting` | 进入视口前约 1.5 屏，或慢速滚动经过时，按帧预算升级 |
| Tier 1P 预览文字（v0.5） | 同上（`data-st-ns-tier="1p"`，**非 `.mes`**，仅在预览期出现） | 完整纯文本（去除 HTML/脚本，≤2000 字），数据来自 `/chat-range` 按段返回的 JSONL 行 | 慢网预览期（全量未到）用户上滑使占位进入视口时；全量到达后由 Tier 2 真 `.mes` 取代，永不生成 `.mes`、不挂 iframe/图片/表格 |
| Tier 2 完整 | 真 `.mes`（`updateMessageElement(chat[i], {messageId:i})` 原地生成） | 酒馆原生完整渲染：markdown、正则、图片、iframe、表格、交互组件 | 进入视口附近且滚动空闲 ≥120ms（fling 结束）后升级；**升级后永不降级**，离屏交给现有 `chatVirtualization` + `iframeOpt` |

要点：

- **楼层号从预览起就是真实编号**：尾楼预览直接用缓存 `totalCount` 计算出的真实 `mesid`（如 `#653`），全量后不变；占位节点同样直接写真实 `mesid`，不再出现 `#0..#4 → #653..#657` 的跳变。
- **独立楼层指示器（HUD）**：在 `#chat` 固定位置显示“当前视野首楼 / 总楼层”，如 `#653 / 658`，滚动时 rAF 节流更新；不依赖消息内容是否已渲染，内容空白时也能知道位置；可选点击输入楼层跳转。
- **不再批量插入完整 DOM、也不再 `showMoreMessages(15)`**：全量到达后一次性（超大聊天分帧，每帧 ≤8ms）为 `[0, firstRealMesid)` 铺设 Tier 0 占位节点，同帧锚定；此后滚动过程**只做原地升级**，不再有“向上插入”导致的位置漂移。滚到顶前无需“加载”，因为占位早已存在、滚动条长度从第一帧起就是整篇聊天。
- **外部调用酒馆 `showMoreMessages` 仍兼容（supersede 规则）**：`#show_more_messages` 点击由插件捕获阶段接管并隐藏按钮；但第三方/酒馆内部（如 `/messages` 的 `loadUntilMesId`）直接调用 `showMoreMessages()` 时，酒馆会为占位区间插入真 `.mes`——插件在 `#chat` 的 MutationObserver 里检测到新 `.mes[mesid=X]` 即移除对应 `X` 的占位节点（微任务内完成，绘制前生效，不闪烁、不重复）。
- **锚定统一到一套原语**：任何占位节点高度变化（Tier 0→1→2）前记录 `scrollTop + 首可见楼层节点 + 相对偏移`，同帧补偿；**触摸/惯性滚动进行中只升级视口内及以下的楼层，不升级视口上方楼层**（避免与动量对抗）；仅在脚本批量改动期间临时给 `#chat` 加 `overflow-anchor: none`，平时保留浏览器原生锚定兜底（见 6.5 冲突 D1）。
- **统一帧预算调度器**：滚动/输入/IME 优先；每帧非紧急 DOM 工作 ≤8ms（`requestAnimationFrame` + 时间切片）；fling 期间只做视口内最小升级（Tier 0→1），停下 80~150ms 后把可见楼层升到 Tier 2；`__stNsChatSyncing`（CHAT_CHANGED 监听器链）、生成中、编辑中、打字中暂停 Tier 2 升级。
- **不采用回收式虚拟列表**：酒馆消息高度不定、iframe 异步撑高、第三方扩展直接操作 `.mes` DOM，回收节点易造成位置漂移和扩展失效；占位节点只增不减（除非被真 `.mes` 取代），Tier 2 节点永不销毁，`smartTruncationCount` 只约束“可视区附近最多保留多少个 Tier 2 节点”的预热预算，不做回收。
- **升级后的扩展通知**：Tier 2 升级批次结束后，按批（防抖 ≥150ms）派发一次 `MORE_MESSAGES_LOADED`（与酒馆 `showMoreMessages` 结束时的行为一致），让 JS-Slash-Runner 等把新出现的 ```` ```html ```` 楼层挂载为 iframe；**不逐楼派发 `CHARACTER_MESSAGE_RENDERED`**（避免数据库/记忆类扩展误判为新消息）。
- **需要新增/调整的文件**：`style.css`（占位节点样式、Tier 1 样式、HUD 样式）、`index.js` 新增占位/分层渲染器与帧预算调度器、`installInstantLastFloor` 回填循环替换为占位铺设 + 升级调度、楼层 HUD、`mesHeightIo`/`scrollOpt` 锚点适配（见 6.5）。

**验收指标**：

- fling 期间长任务（>50ms）次数 ≈ 0，掉帧率明显下降；
- 快速滑过时每楼至少显示“楼层号 + 文本预览”，无整屏空白；
- 上方插入/升级时视野锚点漂移 < 2px；
- 停止滚动后 200ms 内可见楼层完成 Tier 2 升级；
- 楼层 HUD 与实际视野首楼一致。

### 6.5 与现有优化项的协同 / 冲突审计（v0.3 新增）

> 原则：本插件是“整体优化插件”，任何新机制都不能让已有优化失效或互相抵消。下面逐项审计现有优化与本次改造（预览层 + CAS + 占位/分层渲染）的交互，给出“保留 / 改造 / 禁用”结论。

#### 6.5.1 现有优化项清单（代码位置以前端 `index.js` 为准）

| 优化项 | 机制 | 与本次改造的关系 |
|---|---|---|
| `tailCacheInstantLoad` + `backgroundPrewarmCache` | 拦截 `/api/chats/get` 返回尾楼假数组；Worker 拉全量；`/chat-tail` 预缓存 | 读侧改为展示层预览后，缓存/Worker/预取全部保留，只去掉“假数组交给酒馆” |
| `autoRestoreLastChat` | 启动首屏注入上次聊天的 DOM 快照（`data-st-ns-chat-preview="1"`） | 并入预览层，作为预览来源 A（DOM 快照），来源 B（尾楼消息渲染） |
| `smartTruncation` + `instantLastFloor` | `power_user.chat_truncation=2` 只渲染尾 2 楼；`runBackfill` 每 1.5s `showMoreMessages(1)` 补到 25 楼 | 保留 `chat_truncation=2`；`runBackfill` 替换为“铺占位 + 升级调度”，不再用 `showMoreMessages` 回填 |
| `autoLoadOnScroll` | 距顶 480px 时 `showMoreMessages(15)` | 不再需要：占位已覆盖全部历史；改为“视口附近预升级”的触发条件 |
| `chatVirtualization` | `mesHeightIo` 实测高度写 `contain-intrinsic-size`，离屏（>600px）楼层 `data-st-ns-cv="1"` 启用 `content-visibility:auto` | 仅作用于 Tier 2 真 `.mes`；占位节点天然不参与；升级时需清/重测（冲突 C2） |
| `tableOpt` | `.mes_text` 内 table/pre/details 的 `contain` / `content-visibility` | 不变，只作用于 Tier 2 的 `.mes_text`；占位节点无表格 |
| `iframeOpt` | 离屏 iframe 冻结动画（700px 预热），**不销毁 iframe** | 不变；Tier 2 永不降级、不销毁，保证 iframe runtime 不丢 |
| `scrollOpt` + `installEditScrollGuard` | 视口末尾楼层锚定、ResizeObserver 观察锚点±邻居、`MutationObserver` 子楼层增删补偿、编辑时 minHeight 守卫 | 锚点原语统一；`findAnchorAtViewport` 需识别占位节点；触摸中不升级视口上方（冲突 D1） |
| `imeGuard` / `typingOpt` / `snappyUi` / `instantMenus` / `panelIsolation` / `thScriptStagger` | 输入法分离式布局、打字停动画、面板隔离等 | 无直接冲突；帧调度器在 IME 动画/打字期间暂停 Tier 2 升级 |
| `keepAliveGen` / 断点续传 / v2 stream | 生成中保活、定稿直写、`chat_persisted` 同步 | 只保证：不触碰 `.last_mes`；生成中暂停升级；定稿局部更新后同步占位/升级状态 |
| `cssSnapshot` / 背景/视频/零模糊 / CDN 缓存 | 首屏样式快照、背景降载 | 完全无冲突 |
| `emitChatLoadedAfterRerender` / `__stNsChatSyncing` | 重绘后补发 `CHAT_LOADED`；`CHAT_CHANGED` 监听器链期间置位 | 保留；`__stNsChatSyncing` 期间暂停 Tier 2，只允许 Tier 0/1 |

#### 6.5.2 冲突与对策矩阵（重点）

| 编号 | 冲突点 | 如果不处理会怎样（负优化） | 对策 |
|---|---|---|---|
| C1 | 占位节点若做成 `.mes` | 酒馆 `showMoreMessages` 用首个 `.mes` 的 `mesid` 推算范围，会把占位当“已渲染”而永不补真内容；`getFirstDisplayedMessageId` / `redisplayChat` / 插件自身 `renderedMes` 连续楼层校验全部误判；JS-Slash-Runner 等扩展扫描 `.mes` 会把 200 字占位当真实内容解析 | 占位节点用 `div.st-ns-floor-skel[data-st-ns-mesid][data-st-ns-tier]`，**不带 `.mes` 类**；升级时才用 `#message_template .mes` 克隆 + `updateMessageElement(chat[i], {messageId:i, messageElement})` 生成真 `.mes` 替换占位；MutationObserver 实施 supersede（真 `.mes` 出现即删同 `mesid` 占位） |
| C2 | `chatVirtualization`（`content-visibility:auto` + `contain-intrinsic-size`）与分层渲染叠加 | 占位节点被写入“骨架高度”的 intrinsic-size 后，升级成 100KB 长楼高度从 ~120px 变成 ~3000px，若此时仍处于 skipped 状态，滚入视口瞬间撑开→跳屏；且 `data-st-ns-cv="1"` 是粘性属性，升级后不更新高度会长期用错高度 | ① 占位节点永不启用 `content-visibility`（本身极轻，无需跳过）；② 升级 Tier 2 时先移除 `data-st-ns-cv` 与 inline `contain-intrinsic-size`，原地填充后同帧量高并锚定；若升级点仍在离屏区（≥1 屏外），再写回真实 `contain-intrinsic-size` + `data-st-ns-cv="1"`；③ `mesHeightIo` 只观察 `:scope > .mes:not(.last_mes)`（占位天然不在内），但 `scanMesForHeight` 需在新 `.mes` 出现后及时调用（沿用 childList 120ms 防抖）；④ 由于 Tier 2 节点总数大幅减少，把 `mesHeightIo` 的 `rootMargin` 从 `600px` 放宽到 `1200px`：最近访问过的楼层保持热渲染，fling 回滑不空白（这是“占位架构”带来的额外收益） |
| C3 | Tier 2 升级 / 降级与 `iframeOpt`、JS-Slash-Runner runtime store | 若像 v0.2 设想“离屏降级回 Tier 0/1”，必须销毁 iframe DOM；JS-Slash-Runner 的 runtime store 会认为该楼已渲染而不再挂载，回滑后 ```` ```html ```` 退化成原始代码块（现有注释 7148 行已记录过此坑） | **Tier 2 永不降级、永不销毁**；离屏只靠 `content-visibility` 跳过绘制 + `iframeOpt` 冻结动画；升级批次结束防抖派发一次 `MORE_MESSAGES_LOADED`（与酒馆 `showMoreMessages` 一致），让前端助手挂载新 iframe；不逐楼派发 `CHARACTER_MESSAGE_RENDERED` |
| C4 | 占位高度变化 / 升级与 `scrollOpt` 锚定、浏览器原生 `overflow-anchor` | `scrollOpt` 的 `anchorRo` 只观察锚点及上方 10 楼、下方 2 楼；在更远处升级导致高度变化不会被它补偿；`isUserTouchingChat` 期间 `compensateAnchorShift` 直接 return；若全局 `overflow-anchor:none` 又漏掉某种酒馆原生操作，会从“有锚定”退化成“乱跳” | ① 新增统一锚点原语 `__stNsAnchor`（capture / restore / `withAnchor(fn)`），`scrollOpt`、回填、升级、预览替换全部走它；升级前显式 capture，升级后**同帧** restore，不依赖邻居观察窗口；② 触摸/惯性滚动中只升级视口内及以下楼层，视口上方延迟到滚动停止 120ms 后；③ **不全局** `overflow-anchor:none`，只在脚本批量改动期间给 `#chat` 加 `html[data-st-ns-anchor-manual="1"]` 临时关闭，结束后恢复，保留原生锚定作为其它路径的兜底；④ 沿用现有保护：`st-ns-sending`、`stNsImeAnim`、`stNsKbOpen`、编辑框存在时不升级 |
| C5 | `smartTruncation` / `instantLastFloor` / `autoLoadOnScroll` 语义 | 旧逻辑每 1.5s 补 1 楼、滚动距顶 480px 才补 15 楼，大聊天要 30s+ 才补到 25 楼；若新方案与旧 `runBackfill` 并存会双重插入/互相抢 `showMoreMessages` | 删除旧 `runBackfill`/`maybeAutoLoadOlder` 的 `showMoreMessages` 调用，统一由占位/升级调度器接管；保留 `applySmartTruncation`（`chat_truncation=2`）与 `onShowMoreClickCapture` 思路（改为捕获阶段拦截点击、隐藏 `#show_more_messages`）；`chat_truncation=1000000` 事件保护不变（仍防前端助手 `better_message_to_load` 裁剪 DOM）；`smartTruncationCount` 重新定义为“首屏/空闲时预热升级到 Tier 2 的楼层数预算（默认 25）”，`autoLoadOnScroll` 重新定义为“滚动时按需升级占位楼层”的开关 |
| C6 | 第三方扩展在 `CHAT_CHANGED` / `CHAT_LOADED` / `MORE_MESSAGES_LOADED` 扫描 `.mes` | 若 CHAT_CHANGED 期间 DOM 里混入 600 个占位节点，扩展若用 `#chat > .mes` 计数不受影响，但若用 `#chat > *` 或统计高度会看到占位；若升级后不通知扩展，前端助手 iframe / 数据库卡片 / 正则装饰不会补挂 | 占位不带 `.mes`，扩展按 `.mes` 扫描天然只看到真楼层（与现在 `instantLastFloor` 首屏 2 楼时行为一致）；`__stNsChatSyncing` 期间不升级；升级批次后防抖派发 `MORE_MESSAGES_LOADED`；CHAT_LOADED/CHAT_CHANGED 仍按现状在重绘后补发 |
| C7 | 生成/流式/定稿与 `.last_mes` | 占位铺设或升级若覆盖到最后一条正在生成/被流式更新的 `.mes`，会打断流式渲染或触发 `keepAliveGen` 异常 | 占位范围严格限定 `[0, firstRealMesid)`；`.last_mes` 永不占位、永不升级；`isStGenerationActive()` / `.mes_streaming` 存在时暂停 Tier 2 升级；定稿 `triggerSafeReload` 的 diff 局部更新只针对真 `.mes`，新增/变更楼层走正常 `updateMessageElement`，必要时同步删除其占位 |
| C8 | `scrollOpt` 的 `stNsScrolling` / `st-ns-sending` 与占位升级相互触发 | 升级导致 `scrollTop` 写入会触发 `onScroll` → `setRootFlag('stNsScrolling', true)` → 160ms 内所有回填/升级被 `isUserScrolling()` 判定为用户滚动而暂停，形成“越升级越暂停”的假卡顿 | 升级/锚定写入 `scrollTop` 前后复用 `selfAdjustingScroll` + `ignoreSelfScrollUntil` 机制（或统一到 `__stNsAnchor` 内部），确保脚本自身滚动不触发 `stNsScrolling` 与 `clearCurrentAnchor` |
| C9 | 预览阶段（全量未到）与 `pendingFullLoad` 锁、`autoRestoreLastChat` 预览节点（v0.5 修订） | 预览节点是 `.mes[data-st-ns-chat-preview="1"]`，会被 `showMoreMessages`/`getFirstDisplayedMessageId` 计入；全量到达时若不清除会与真楼层重复；若预览期用 `.mes` 承载 `/chat-range` 取回的楼层，会被扩展当成真实消息挂载 iframe、参与 `redisplayChat` | 预览节点维持现状：只展示、禁用按钮、不产生 baseHash；预览期铺的 Tier 0 占位与 Tier 1P 文字层均**不带 `.mes`**，扩展按 `.mes` 扫描只看到真楼层；`/chat-range` 取回内容只进预览缓存不进 `chat[]`；全量到达后由 `printMessages` 清空 `#chat` 或插件显式移除预览节点，再用真 `.mes` 按 mesid 接管（同一套 supersede 规则） |

#### 6.5.3 净收益说明（为什么整体是优化而不是负优化）

- **DOM 数量**：旧方案首屏补到 25 个完整 `.mes`（每楼可能 100KB 文本 + 表格/iframe），新方案首屏只有尾 2 个真 `.mes` + 轻量占位，完整 `.mes` 只在用户实际看过的楼层存在 → 内存、样式计算、布局成本都下降，`content-visibility` 反而可以放宽阈值（冲突 C2 第 ④ 点）。
- **主线程长任务**：旧方案 `showMoreMessages(15)` 一次同步跑 15 次 `updateMessageElement`（markdown + 正则 + 消毒），是 fling 白屏/掉帧的主要来源；新方案占位铺设是纯字符串 + `createElement`，升级被切到 ≤8ms 帧预算内。
- **滚动条与定位**：占位从第一帧起给出完整滚动高度与真实楼层号，滚动条不再“越滑越长”，配合 HUD 解决“不知道在第几层”。
- **不牺牲任何已有优化**：尾楼秒开、首屏 DOM 快照、Worker 拉全量、预缓存、iframe 冻结、表格隔离、编辑守卫、IME 保护全部保留；改动只集中在“回填方式”和“离屏渲染策略”两处。

#### 6.5.4 量化验收（A/B 对比，手机真机 + Playwright/CDP CPU 4x 降速）

| 指标 | 现状（v0.2 代码） | 目标 |
|---|---|---|
| 全量到达 → 可上滑看到 25 楼内容 | ~34s（1 楼/1.5s） | < 300ms（占位即时可见） |
| fling 上滑 100 楼长任务（>50ms） | 多次（15 楼批量插入） | 0~1 次 |
| fling 中整屏空白帧 | 常见 | 0（占位/文字层始终有内容） |
| 首屏完整 `.mes` 数量 | 25 | 2 + 视口附近按需（≤ 约 10） |
| 锚点漂移 | 上方插入时明显 | < 2px |
| 打开聊天首屏时间 / 保存路径耗时 | 基线 | 不劣于基线（读路径不回归，写路径 CAS 单次 sha256 缓存命中） |
| 扩展回归 | — | JS-Slash-Runner ```` ```html ```` 楼层在升级后正常挂 iframe；编辑/删除/Swipe/生成/定稿/切聊天无异常 |

若 A/B 任一指标劣于基线，则通过设置 `tieredRendering`（默认开）单独关闭分层渲染回到旧的 `showMoreMessages` 回填路径，保证可回退。

### 6.6 视频 / 背景子系统审计与改造（v0.4 新增）

#### 6.6.1 现状（已做得好的部分，保持不动）

- **首帧静图三层锁定**：后端 `<head>` 注入的 `EARLY_BOOT_SCRIPT` → 前端模块顶层（index.js 107–121）→ `installAnimatedBgOptimizer` 末尾（10099–10163）。播放列表与伴侣视频**共用** `st_ns_playlist_active_v1` / `st_ns_playlist_poster_v1` / `st_ns_playlist_poster_path_v1` 三个键，无锁即酒馆原生背景。
- **双缓冲无缝切换**：`prewarmNextVideoElement`（`#st_ns_bg_video_next`，`loadeddata` 后静音 play→pause 解出首帧）；`mountVideoPlayer` 中 `demoteOldVideo` 把旧 `<video>` 改名 `st_ns_bg_video_old` 垫底（暂停、保留最后一帧），新视频 `playing` 后 rAF 才销毁旧节点，最长 2.5s 兜底。
- **静止帧保存**：`grabFrameFromVideoElement`（480px JPEG）→ `saveCurrentPosterFrame` → `savePoster`（服务端 `/bg-poster` 落盘 + LS/IDB 缓存 + `syncBootLock`）；离开时 `captureOnHide` + `/video-poster-sync`（keepalive）让后端 ffmpeg 对缓存文件抽帧，写入 `latest-posters.json`。
- **网络与解码侧**：服务端 SMB/Web/local 缓存与预取、慢源熔断（`slowItemIds`/`slowServerKeys`）、自适应预缓冲门限（`runPrebufferGate`）、生成期限速（`videoMaxKBps`/`videoGenMaxKBps`/`pausePrefetchDuringGen`）、`visibilitychange` 暂停/恢复。

#### 6.6.2 一致性缺陷与修复（编号 V1–V7）

| 编号 | 级别 | 问题 | 修复 |
|---|---|---|---|
| V1 | **高** | 启动时 `latest-video-poster` 只校验 `entry.path === bootResumePath`，**不比较 `entry.time` 与本地 `meta.time/updatedAt`**。后端 ffmpeg 在视频未缓存/忙/超时时会静默跳过，`latestPostersMap` 留着旧时间戳海报；下次启动它覆盖本地更新的海报，而续播点用本地 `meta.time` → **画面停在旧位置、视频从新位置播**（前端 10115–10126，后端 3751–3816） | 采纳服务端海报前校验：`entry.path === bootResumePath` 且 `Math.abs(entry.time - localMeta.time) <= 1.5s`（或 `entry.updatedAt >= localMeta.updatedAt`）；否则保留本地海报。服务端条目补充 `mode/posterKey` 便于校验 |
| V2 | **中** | 伴侣视频模式只有 `loadeddata+900ms` 与 `onhide` 更新 `compCache`（海报+time）；恢复时 `compCache.time` 又优先于每 2.5s 写入的 `videoProgressMap`。崩溃/后台被系统杀（无 pagehide）后进度回退到很早的位置（7884–7952） | 伴侣模式增加 `playing`/`seeked`/每 30s/`pause` 的抓帧刷新（与播放列表对齐，节流）；恢复时取 `max(compCache.time, progressMap[compKey])`，若进度表更新超过 3s 则优先进度表并异步补抓帧 |
| V3 | 低 | `saveCurrentPosterFrame` 在帧 >240KB 时会**再抓一次帧**写 LS（8983–8987），LS 帧时间比 `meta.time` 晚 1–2s | 只抓一次帧；超限时对同一帧降采样/降质量重编码，不重新 `drawImage` |
| V4 | 低 | 海报 key 只按规范化路径/URL（`playlist::<mode>::<path>`、`normalizeBgKey`），同名文件被替换/列表重扫后旧海报仍命中路径 | key 追加文件身份：本地/SMB 用 `size + mtime`（可取得时），Web 用 `size + path`；取不到则保持原 key，避免误判 |
| V5 | 低 | 播放列表为空/全失效回退 native 时，启动仍走播放列表分支显示旧 playlist 海报，`APP_READY` 后 `fallbackToNativeBg()` 才切走；`applyPlaylistPosterToBg1`/模块级 `syncBootLock(plCache)` 不校验 `plCache.path` 是否等于当前续播路径（10099–10129、8195–8201） | 引入 `effectiveBg` 启动快照（6.6.3）；`PL_POSTER_CACHE`/`COMP_POSTER_CACHE` 读取时一律校验 `path` 与当前有效项一致 |
| V6 | 低 | 客户端 `POST /bg-poster` 与后端 ffmpeg `/video-poster-sync` 写同一个 `sha1(posterKey).jpg`，返回 URL 一个不带 `?v=` 一个带 `?v=now` → 同一文件两个缓存键 | 统一由服务端返回带 `?v=<updatedAt>` 的 URL；`/bg-poster/:file` 无 `v` 时保持 `no-cache`，有 `v` 时 `immutable`（现状保留），前端只用带 `v` 的 URL |
| V7 | 低 | 服务端保存失败时 `finalPoster = dataUrl` 会写入 `settings.videoResumePoster` 并 `saveSettingsDebounced()` → `settings.json` 膨胀（~100–240KB base64），且每次抓帧（playing/seeked/每 60s/hide）都触发一次保存（9006–9019） | `settings.videoResumePoster` 只存短 URL；base64 仅存 IDB；`saveSettingsDebounced` 仅在切换视频/隐藏/暂停时调用 |

#### 6.6.3 启动前判定：统一 `effectiveBg` 快照

新增单一 LS 键 `st_ns_effective_bg_v1::<user>`：

```json
{ "mode": "playlist|companion|native", "enabled": true, "posterKey": "...", "posterPath": "...", "time": 123, "posterRef": "shortUrl 或 dataUrl", "updatedAt": 0 }
```

- 写入点：`syncBootLock`、`saveCurrentPosterFrame`、`captureCompanionPoster`、`restoreToNativeBg`、`fallbackToNativeBg`、总开关/模式切换；
- `<head>` 早脚本、模块顶层、`installAnimatedBgOptimizer` 三处**共用同一判定**：
  1. `enabled && mode !== 'native' && posterRef && posterPath === resumePath` → 锁定静止帧；
  2. `enabled && mode !== 'native' && 无 poster` → 是否用黑底占位代替酒馆壁纸（见开放问题 14）；
  3. `!enabled || mode === 'native'` → 不加锁，显示酒馆原生背景。
- 后端 `EARLY_BOOT_SCRIPT` 与 SSR 注入同时读取 `data/<user>/settings.json` 的 `extension_settings['st-native-smooth'].enabled`（后端已有读 settings.json 的逻辑，见 `getDisabledExtensionsSet`），关闭时不注入早脚本/SSR 样式，避免"关了总开关首屏仍套用旧 SSR"。

#### 6.6.4 性能优化项（编号 P1–P8）

| 编号 | 问题 | 优化 |
|---|---|---|
| P1 | `window.resize` 未防抖，`applyVideoFitAndRotation` 每次重新 `grabFrameFromVideoElement(video, 640)`（canvas + `toDataURL`）+ 重设 `blur img.src`；`cachedPoster` 参数从未被传入（8620–8625、8600） | resize 防抖 150ms；`#st_ns_bg_blur_fill` 已有当前视频帧时直接复用，不再抓帧；`cachedPoster` 真正接上（用最近一次海报） |
| P2 | `blur_fill` 用整屏 `filter: blur(24px)` 叠在 640px dataURL 上，手机 GPU 合成成本高 | 改为 48–64px 小图（canvas 一次 `ctx.filter='blur(6px)'` 预模糊）拉伸铺满，替代 CSS 大半径 blur |
| P3 | 预热视频 `preload='auto'` 且 `play()`→`pause()`，当前视频播放时同时占第二个硬解/带宽；`loadedmetadata` 与 `loadeddata` 各调一次 `applyVideoFitAndRotation` → 每次预热抓两次 640px 帧（7770–7792） | 预热只保留 `loadeddata` 一次 fit 且不抓帧（模糊帧等切主后再设）；`isGenerating` 或 `pausePrefetchDuringGen` 时暂停预热；首帧解出后可按需释放解码器 |
| P4 | 抓帧触发点过密（`playing`/`seeked`/60s/`pause`/`onhide`）且每次写多个 base64 LS 键 + 每次 `saveSettingsDebounced` | 按时间差去重（<1s 跳过）；服务端上传只在暂停/隐藏/跳转稳定后；LS 只存短 URL + 元数据，base64 只进 IDB |
| P5 | `skipDark` 用 `getImageData(24×24)` 对整帧做同步 GPU 回读；每次抓帧新建 canvas | 复用单个离屏 canvas；`skipDark` 先 drawImage 到 8×8 小 canvas 再采样 |
| P6 | `saveCurrentPosterFrame` 先把 `bg1.style.backgroundImage` 设为 dataURL，服务端返回后再设为 URL（两次解码重绘） | 只在服务端 URL 返回后设置一次；video 节点挂载中时跳过设置 `#bg1` 背景 |
| P7 | `isStartupBusy()` 要求 `APP_READY` 后满 8 秒才从海报切原生动画背景/视频，观感上静态 8 秒（7668–7674、8100–8130） | 改为"首屏聊天 settle 或空闲"触发（保留最短 1.5s 防抖），可通过设置回调 |
| P8 | `canHardwareDecodeExt` 每次调用创建 `<video>` 探测，`addToPlaylist` 逐项调用（8520–8532） | 按扩展名缓存探测结果 |

### 6.7 功能项优化覆盖与总开关矩阵（v0.4 新增）

> "总开关"指设置页 `启用性能优化总开关`（`settings.enabled`）。审计基准：当前前端 `index.js` 的 `activateOptimizers` / `deactivateOptimizers`、各模块内的 `settings.enabled` 判断、`applyBodyFlags` 的 CSS 标志清理，以及后端 `<head>` 注入逻辑。

| 功能项 | 优化手段 | 总开关当前是否管住 | 改造后 |
|---|---|---|---|
| `tailCacheInstantLoad` 尾楼秒开 | 拦截 `/api/chats/get` 返回尾楼 + 后台 Worker 拉全量 | ✅（拦截判断含 `settings.enabled`；但保存锁分支缺门控，见下） | 保留并改为展示层预览，无假数组 |
| `backgroundPrewarmCache` 预缓存 | `/chat-tail` 预取最近聊天 | ✅（4450/4501） | 保留 |
| `autoRestoreLastChat` 首屏恢复 | localStorage DOM 快照提前注入 | ⚠️ 部分：`saveCurrentChatDomSnapshot`/`applyLastChatPreviewEarly` 有判断，但 `recordCurrentChat`（CHAT_CHANGED/pagehide/visibilitychange）**未判断**，关了仍写 `LAST_ACTIVE_CHAT` 并 POST `/last-active-chat` | 并入预览层；补齐 `recordCurrentChat` 门控 |
| `smartTruncation` + `instantLastFloor` | `chat_truncation=2` + 后台逐楼 `showMoreMessages` | ✅（1855/1954/2037/2155） | 保留 `chat_truncation=2`，回填改占位+升级 |
| `autoLoadOnScroll` | 距顶 480px 自动 `showMoreMessages(15)` | ✅（2054/2110） | 改为占位按需升级开关 |
| `chatVirtualization` | 实测高度 `contain-intrinsic-size` + 离屏 `content-visibility:auto` | ✅（`activateOptimizers` 卸载观察器 + CSS 标志清除；`mesHeightIo` 回调本身无判断但会被 disconnect） | 仅 Tier 2 使用，`rootMargin` 放宽到 1200px |
| `tableOpt` | 表格/代码块 `contain` / `content-visibility` | ✅（纯 CSS，`applyBodyFlags` 删 `stNsTableOpt`） | 不变 |
| `iframeOpt` | 离屏 iframe 冻结动画（700px 预热） | ✅（4714 + cleanup 解冻） | 不变 |
| `scrollOpt` | 视口锚定 + ResizeObserver/MutationObserver 补偿 + 编辑守卫 | ✅（1550/1660/1745 + cleanup） | 锚点统一为 `__stNsAnchor` |
| `editScrollGuard` | 编辑长楼时 minHeight 守卫 | ✅（4860–4935 多处） | 不变 |
| `imeGuard` | 分离式输入框架构 + `--st-ns-ime-*` 变量 | ✅（692/806…/`__stNsDisableKbFilter`） | 不变 |
| `typingOpt` / `snappyUi` / `blurMode` | 打字停动画 / 面板 0ms 过渡 / 毛玻璃降载 | ✅（纯 CSS 标志 + `applyBodyFlags` 清理） | 不变 |
| `instantMenus` | 抽屉 `slideToggle` duration=0 | ✅（4604 判断 + cleanup 还原） | 不变 |
| `panelIsolation` | 面板隐藏态隔离 | ✅（4633/4663/4685 + cleanup） | 不变 |
| `thScriptStagger`（事件分帧） | `eventSource.emit` 分帧 + 事件期 `chat_truncation=1000000` 保护 | ✅（7158/7159/7162，关闭时走 `origEmit`） | 不变 |
| `cssSnapshot` | 首屏样式快照 + 后端 SSR 注入 | ⚠️ 部分：前端判断 `enabled && cssSnapshot` 并移除 `#st_ns_ssr_css`；但后端 `<head>` 仍无条件注入 SSR 样式（等前端 init 才移除，关闭后首屏短暂套用） | 加版本号；后端读 settings.json 的 enabled/cssSnapshot 决定是否注入 |
| `cdnLocalCache` | CDN 资源 IDB 缓存 + manifest 限流 | ✅（fetch 内判断 `enabled && cdnLocalCache`）；⚠️ `prewarmCdnMemCache()` 在 init 无条件跑（仅读 IDB，开销小） | 补齐 prewarm 门控 |
| `bgAnimatedDefer` + 视频/背景系统 | 静图首帧锁、双缓冲切换、缓存预取、预缓冲门限、慢源跳过 | ✅ 基本（`getActivePlaylistMode`/`handleBg1Mutation`/jQuery 补丁/`restoreToNativeBg` 均判断；播放器条 `syncVisibility` 判断）；⚠️ `installAnimatedBgOptimizer` 安装一次无 cleanup，靠内部判断 | 按 6.6 修复一致性 + 性能项 |
| `playerBarVisible` 播放器条 | 顶部控制器 UI | ✅（`syncVisibility` 判断 `settings.enabled`；但 DOM 仍注入） | 不变（注入本身可延迟到 enabled） |
| 酒馆背景"伴侣"页签 `installNativeBgCompanionTabs` | 背景页注入伴侣视频页签 + 缩略图抓取队列 | ❌ **未管住**：仅 11023 一处判断，页签注入/缩略图队列在关闭后仍运行 | 补齐门控，关闭时不注入/不抓缩略图 |
| 断点续传 / 保活 `keepAliveGen`、`v2StreamResume` | 生成请求拦截、断流保活、定稿 | ❌ **未管住**：`stream-resume-client.js` 1391 行 `isKeepAlive = Boolean(settings?.keepAliveGen || settings?.v2StreamResume)`，**未检查 `settings.enabled`**（`keepAliveGen` 默认 true） | 增加 `settings.enabled !== false` 判断；定稿/续传写路径另受 CAS 保护 |
| 后端 `fastChatGetMiddleware` / `chat-tail` / 安全守卫 | 零拷贝读取、尾楼接口、断崖/版本守卫 | 后端无总开关概念（读优化语义透明；安全守卫应常开） | 读优化保持；安全守卫**不受总开关影响**（见开放问题 16） |
| ACU 桌宠隐藏轮询 | `pollAcuPet` 每 2s 轮询数据库 API 写 LS/`data-st-ns-hide-acu-pet` | ❌ **未管住**：`boot()` 中无条件运行（11115–11136） | 补齐门控 |
| 早脚本 `EARLY_BOOT_SCRIPT` | 核心脚本预取、early boot 锁、boot preview、QRA/ACU/playlist 首帧锁 | ❌ 无 enabled 判定（仅看各自 LS 键）；`stNsEarlyBootLock` / `stNsAcuGate` 无条件置位 | 后端读 settings.json enabled；前端写入 `st_ns_plugin_enabled_v1`，早脚本据此跳过全部注入 |
| `applyBodyFlags` 关闭清理 | 删除各 `data-st-ns-*` 标志 | ⚠️ 漏清 `stNsImeAnim` / `stNsKbOpen` / `stNsZeroBlur` / `stNsDraggingPet` / `stNsAnchorManual`（部分由其它函数清） | 补齐清理清单 |

**总开关补齐方案**：

1. 新增统一入口 `isPluginEnabled()`；所有 `settings.enabled` 判断改走它（便于后续加调试开关）。
2. 前端在 `activateOptimizers`/`applyBodyFlags` 时写 `st_ns_plugin_enabled_v1::<user> = '1'|'0'`（同时可写 cookie 供后端 SSR 判定）。
3. 后端在 SSR 注入前读取 `data/<user>/settings.json` 的 `extension_settings['st-native-smooth']`：`enabled === false` 时**不注入** `#st_ns_ssr_css`、`EARLY_BOOT_SCRIPT` 中的优化部分（保留安全守卫与必要路由）；`enabled` 缺省视为开。
4. 补齐上表标 ❌/⚠️ 的 7 处：stream-resume keepAlive、`recordCurrentChat`、`installNativeBgCompanionTabs`、`pollAcuPet`、早脚本/SSR 注入、tail-cache 保存锁分支、`applyBodyFlags` 清理清单 + CDN prewarm 门控。
5. **语义边界**：总开关只关"优化/增强/UI"，**不关**数据安全守卫（`chatSaveCliffGuardMiddleware`、CAS、写前快照）；后端安全中间件始终生效（见开放问题 16）。

### 6.8 版本化缓存与"零操作更新"（v0.4 新增）

目标：用户更新插件（前后端代码替换/重启酒馆）后**不需要手动清样式快照、尾楼缓存、海报缓存或 CDN 缓存**，首次打开自动失效旧缓存并后台重建；前后端即使只更新了一侧也不丢数据。

1. **版本常量**：前端 `index.js` 顶部 `const PLUGIN_BUILD = 'vX.Y.Z-YYYYMMDD'`（每次发布递增）；后端 `/status` 返回 `{ build }`；前端启动后比对，不一致时在状态条提示"前后端版本不一致"（不阻塞功能）。
2. **带版本的存储**：
   - CSS 快照：LS key 改为 `st_native_smooth_css_snapshot_v2::<user>`（key 含 schema 版本），快照对象加 `pluginVersion`；IDB 同；服务端 `user-state/<h>/css-snapshot.json` 加 `pluginVersion`，SSR 注入前校验：不匹配则不注入并记录日志，等前端首次 `POST /css-snapshot` 覆盖。**旧 key/旧快照自动被忽略**，无需用户清理。
   - 尾楼缓存：`{ schema: 2, header, tail, totalCount, updatedAt }`；读取时 `schema !== 2` 时仅当字段齐全才作为"预览数据"降级使用，否则忽略并重建；绝不用于 baseHash。
   - 海报缓存：`PL_POSTER_CACHE_LS_KEY` / `COMP_POSTER_CACHE_LS_KEY` / `BG_POSTER_LS_KEY` / `latest-posters.json` 均加 `schema` 字段；缺字段按无缓存处理。
   - CDN 缓存：`st_ns_manifest_cache_v1` 已带版本；核心脚本预取键 `st_ns_core_opt_v` 改为 `st_ns_core_opt_v::<PLUGIN_BUILD>`，更新后重新预取。
3. **更新流程不变**：仍是"更新前后端文件 + 重启酒馆"（或 git pull + 重启），**不新增任何用户手动步骤**；旧缓存由版本戳自动失效。
4. **前后端独立升级兼容**：新增请求头 `X-ST-NS-Client: 2` 与 `/status` 的 `capabilities`；后端 `casRequireBase` 仅当客户端声明 v2 时强制（老前端走现有规则，避免"只更新后端导致保存全 409"）；前端在收到后端能力声明前不启用 Tier 占位/CAS 依赖的新流程（按能力降级）。
5. **回滚**：旧版本读不到新 key（CSS 快照）会按"无快照"启动并重新采集；尾楼/海报缓存新 schema 保留旧字段，旧版本仍可读取；服务端 `css-snapshot.json` 缺 `pluginVersion` 视为旧版快照，新后端忽略并等待重建；新前端遇到缺 `capabilities` 的旧后端自动关闭 CAS 强制与分层渲染（走旧回填路径）。

### 6.9 记忆 / 数据库类扩展兼容性审计（v0.7 新增）

> 审计对象：鱼忆 `fish-memory` 1.2.0（PC 已装，手机未装）、龙血玄黄·数据库 `shujuku` 2.1.7（手机）/ 2.1.2（PC）、`LoreCodex` 3.5.0、故事神谕 `story-oracle` 2.5.2、柏宝砚 `ST-BaiBai-Inkwell` 0.4.2、分幕联动 `actlink` 2.3.15、隐藏助手 `hide` 4.5.2；附带检查 柏宝箱 `ST-BaiBai-Tools` 1.2.1 与 鸡尾酒+ `cocktail-plus` 0.1.24（属优化插件，单列）。

#### 6.9.1 接入方式总表

| 扩展 | 数据落在哪 | 读聊天方式 | 写聊天方式 | 事件 / DOM 依赖 | 与改造的冲突点 | 结论 |
|---|---|---|---|---|---|---|
| **鱼忆 fish-memory** | `chat_metadata.dwm`（schema 2/3 + revision/chatId/parentId）；设置 `extensionSettings.dwm` | `/api/chats/get`（`cache:'no-cache'`，全量）+ `chat[]`/`chatMetadata` | **直接** `POST /api/chats/save`（整份 `[header,...chat]`，`force:false`，**无 baseHash**），写完 `/api/chats/get` 回读逐条校验；自带 revision CAS + 最多 3 次重试 | 不碰消息 DOM；监听 `CHAT_CHANGED/MESSAGE_SENT/MESSAGE_RECEIVED/MESSAGE_SWIPED/MESSAGE_DELETED/GENERATION_*`，`CHARACTER_MESSAGE_RENDERED` 只看 `first_message`；`setExtensionPrompt` + `generate_interceptor`（`dwmFilterOutgoingHistory`） | R1 若尾楼拦截误伤它的 `/api/chats/get` → 它会把残片当全量回写（与本次事故同型）；R2 直写无 base 会被 CAS 拒；R5 409 时它自带重试/报错；R6 刷新/切副本后需 `CHAT_CHANGED` 重同步 | ✅ 兼容（落实 R1/R2/R5/R6） |
| **龙血玄黄·数据库 shujuku** | SQLite（wasm）+ `chat_metadata` 容器（作用域/Sheet Guide/飞行模式）+ 消息字段（`TavernDB_ACU_IsolatedData` 等） | `/api/chats/get`（保存后回读、CHAT_CHANGED 水合 SQLite）、`chat[]` | 走宿主 `saveChat()` / `setChatMessages` / `deleteLastMessage` / `addOneMessage`；保存后 `/api/chats/get` 回读比对 | 大量事件（`CHAT_CHANGED` 重活、`MESSAGE_RECEIVED/SENT/DELETED/SWIPED/EDITED`、`USER_MESSAGE_RENDERED`、`WORLDINFO_ENTRIES_LOADED`、`GENERATE_AFTER_DATA`）；DOM：`removeRenderedUserMessage_ACU` 删除 `.mes[mesid]` 并**重编号后续 `.mes[mesid]`**；`refreshMessageBlock_ACU` 调 `updateMessageBlock(mesid, …, {rerenderMessage:true})`；经酒馆助手 `retrieveDisplayedMessage`/`refreshOneMessage` 查 `#chat > .mes[mesid] .mes_text` | R1 回读必须全量；R3 占位无 `.mes`/`mesid` → `updateMessageBlock`/`retrieveDisplayedMessage` 对占位楼层 no-op；删楼重编号让 `data-st-ns-mesid` 失配；R6 CHAT_CHANGED 重活与预览/升级抢主线程；R7 保存失败时它回读比对抛错回滚 | ✅ 兼容（落实 R1/R3/R6/R7） |
| **LoreCodex** | 自有 `/user/files/` + IndexedDB（+ 可选外部服务） | `getContext().chat`、`chatMetadata.note_prompt` | 不写聊天文件 | 监听 `CHAT_CHANGED`；`generate_interceptor`（`loreCodexGenerateInterceptor`）+ `setExtensionPrompt` | 仅要求 `CHAT_CHANGED` 时 `chat[]` 完整（不变量 I1 保证） | ✅ 天然兼容 |
| **故事神谕 Story Oracle** | `chat_metadata`（IF 表/计划/弧光等，`saveMetadataDebounced` → ST `saveChatConditional`）；部分功能向主聊天消息贴标记后保存；另可直接 `POST /api/chats/save` **新建**聊天文件（新 `integrity`、`main_chat`、`force:false`） | `chat[]`、`chatMetadata`、`/api/chats/get` | 经 ST `saveChatConditional`（全量保存）+ 直接新建文件 | 监听 `CHARACTER_MESSAGE_RENDERED/USER_MESSAGE_RENDERED/MESSAGE_SWIPED/EDITED/UPDATED/DELETED/CHAT_CHANGED` 重挂按钮；`.mes[mesid]` 查询；不监听 `MORE_MESSAGES_LOADED` | R2 新建文件无 base 必须走创建模式；R3 其楼层按钮只挂最新 AI 楼（永远是真 `.mes`），不受占位影响；R6 元数据保存走 ST 保存路径受 CAS 保护 | ✅ 兼容（需创建模式 R2） |
| **柏宝砚 BaiBai-Inkwell** | 改写结果写回 `chat[floor].mes`（经 ST 保存） | `getContext().chat[floor].mes`（不要求已渲染） | ST `saveChat` / `updateMessageBlock` + 事件 | 仅编辑当前楼时查 `#chat .mes[mesid]`；监听 `CHAT_CHANGED/CHARACTER_MESSAGE_RENDERED` | 对占位楼层打开改写读 `chat[]` 正常；写回若 `updateMessageBlock` 命中占位则 no-op（同 R3，事件触发升级） | ✅ 兼容 |
| **分幕联动 actlink** | 自有绑定数据；新建分支聊天 | `chat[]`、`/api/chats/get`（全量读某楼/源聊天） | **直接** `POST /api/chats/save` 新建文件（新 `integrity`、继承 metadata、`main_chat`、**`force:true`**） | `USER_MESSAGE_RENDERED/WORLDINFO_ENTRIES_LOADED/CHAT_CHANGED`；不碰消息 DOM | R1 `/api/chats/get` 必须全量；R2 新建文件（目标不存在）即使带 `force:true` 也必须放行创建 | ✅ 兼容（需创建模式 R2） |
| **隐藏助手 hide** | `chat[i].is_system` + DOM `is_system` 属性 | `getContext().chat` | 改 `chat[]` 后由 ST 保存 | 大量 `.mes[mesid]` 选择器 | 占位楼层无 `.mes`，hide 的 DOM 更新不会命中，但 `chat[i].is_system` 已改，Tier 2 升级按 `chat[i]` 渲染会带上隐藏态；需回归确认 `is_system` 样式 | ✅ 兼容（需回归） |
| **柏宝箱 ST-BaiBai-Tools / 鸡尾酒+ cocktail-plus** | 优化插件（非记忆） | 均包 fetch；柏宝箱强制 `chat_truncation=10`；鸡尾酒+ 用 `/fast/chats-save` 快路径（补丁/哈希）再转发原接口 | 需单独审计：快路径是否保留/转发 `X-ST-NS-Chat-Base`、是否绕过 CAS 中间件 | — | ⚠️ 待专项审计（不阻塞记忆插件改造，上线前必须联合验证） |

#### 6.9.2 必须遵守的兼容规则（R1–R7）

- **R1 读接口永不负优化**：`/api/chats/get` 与 `/api/chats/group/get` 对**所有调用方**（酒馆、鱼忆、数据库、故事神谕、分幕联动、第三方脚本）永远返回磁盘全量；展示层预览只画 DOM、不伪造响应体；`/chat-tail`/`/chat-range` 只用于展示并带 `X-ST-NS-Preview-Only: 1`。
- **R2 写路径统一注入 base + 创建模式**：前端 fetch 包装对**所有同源** `/api/chats/save`（含鱼忆直写、ST `saveChat`、故事神谕/分幕联动新建、酒馆助手 `setChatMessages`）自动附加 `X-ST-NS-Chat-Base`（取当前聊天 baseMap；未知则不附加）；任何成功保存响应头回传的新 base 都更新 baseMap。后端：目标文件**不存在** → 创建模式放行（无论 `force` 真假，无需 base，独占 `wx`）；目标存在且无/错 base → 409 `stale_base`（`force` 不豁免）。安全层（注入 base + CAS + 快照）**不受总开关 `enabled` 影响**（总开关只关优化/增强/UI）。
- **R3 占位节点与外部 DOM 操作**：占位节点只用 `data-st-ns-mesid`，不带 `.mes`、不带 `mesid` 属性；监听 `MESSAGE_DELETED`/`MESSAGE_UPDATED`/`MESSAGE_SWIPED`/`MESSAGE_EDITED`/`CHARACTER_MESSAGE_RENDERED`：
  - 收到 `MESSAGE_DELETED`（含数据库"撤销楼层"直接删 `.mes[mesid]` 并重编号后续 `.mes`）→ 按当前 `chat[]` 重建/校正占位层与 `data-st-ns-mesid`，重算 HUD/锚点；
  - 收到 `MESSAGE_UPDATED` 或带 `'extension'` 来源的 `CHARACTER_MESSAGE_RENDERED`/`USER_MESSAGE_RENDERED` 且目标 mesid 仍是占位 → **按需把该楼升级为 Tier 2 真 `.mes`**（`updateMessageElement(chat[i])`），保证数据库 `updateMessageBlock`/`retrieveDisplayedMessage` 在事件后能读到真 `.mes_text`；`updateMessageBlock` 命中占位时本身是安全 no-op（jQuery 空集）；
  - 扩展直接改 `chat[]` 字段（数据库表数据、故事神谕标记、隐藏 `is_system`）后，Tier 2 渲染以 `chat[i]` 为准，不缓存渲染结果。
- **R4 升级通知与事件**：Tier 2 升级批次结束按批防抖派发 `MORE_MESSAGES_LOADED`（与酒馆原生 `showMoreMessages` 一致，JS-Slash-Runner 依赖）；不逐楼派发 `CHARACTER_MESSAGE_RENDERED`。鱼忆/数据库/LoreCodex 不监听该事件；故事神谕的楼层按钮只挂最新 AI 楼（真 `.mes`），不受影响。
- **R5 409 冲突弹窗与扩展自愈**：弹窗全局单例；鱼忆保存失败有自己的 3 次重试/报错文案、数据库 strict 保存有回读校验，允许它们先报错，弹窗只出现一次；用户选"刷新楼层"或"新建副本"后：更新 `chat[]`/`chat_metadata`/baseMap、**派发 `CHAT_CHANGED`**（让记忆插件重新读取 `chat_metadata` 并重新水合 SQLite/状态），不重复弹窗。
- **R6 重活让路**：`CHAT_CHANGED` 监听链期间（数据库 SQLite 水合/向量预热、故事神谕、LoreCodex 检索）`__stNsChatSyncing` 保持置位，暂停 Tier 2 升级与预览取段；空闲预取尾楼上方 1 段推迟到 CHAT_CHANGED 后约 600ms 且无输入/滚动/生成时；生成中/打字中/IME 期间同样暂停。
- **R7 兼容验证**：新增测试 10.5（见下），在手机（shujuku 2.1.7）与 PC（fish-memory 1.2.0 + shujuku + lorecodex + story-oracle）各跑一遍：打开 659 楼聊天 → 上滑/编辑/删除/撤销楼层/发送/生成/定稿/切聊天/新建分支，检查各插件读写回读与数据完整。

#### 6.9.3 其它发现（需后续专项）
- 鸡尾酒+ `cocktail-plus` 的 `/fast/chats-save`（补丁/哈希上传）与 `ST-BaiBai-Tools` 的 fetch 包装、`chat_truncation=10` 强制：都可能绕过或干扰 CAS 头与 `chat_truncation=2`。本轮改造**不直接改它们**，但实现后需联合验证：确认快路径最终仍调用 `/api/chats/save` 且保留 `X-ST-NS-Chat-Base`；若其重建请求丢弃自定义头，需在 fetch 包装里对 `/fast/chats-save` 也注入 base（或与作者协调）。
- 手机未安装 fish-memory；其适配按 PC 1.2.0 源码审计，安装后按 10.5 回归。

---

## 7. 文件与代码改动清单

| 文件 | 位置/函数 | 改动 | 风险 |
|---|---|---|---|
| `plugins/st-native-smooth-server/chat-store.js` | 新增 | hash 缓存、`commitChatFile`、写前快照 | 低（新文件） |
| `plugins/st-native-smooth-server/index.js` | `fastChatGetMiddleware`（约 1204-1300） | 全量 get / 群聊 get 增加 `X-ST-NS-Chat-Base` | 低 |
| 同上 | `chatSaveCliffGuardMiddleware`（约 1726-1990） | 规则 3 改为 CAS；409 `stale_base`；成功回传新 base；保留规则 1/2 兜底 | 中（保存主路径） |
| 同上 | `chat_persisted` 广播构造 | 载荷加 `baseHash`、`msgCount` | 低 |
| `plugins/st-native-smooth-server/stream-resume.js` | `/gen-finalize-message`（约 2405-2545） | 增加 `baseHash` 校验；改走 `commitChatFile`；去掉 `forceAfterReload` 盲写 | 中高（定稿主路径） |
| 同上 | `recoverPendingJobsOnBoot`（约 1720-1809，写盘 877-878） | 改走 `commitChatFile` + 写前快照 | 中 |
| `st-native-smooth/index.js` | 尾楼缓存拦截块（约 3560-4140） | 移除“返回截断响应给 ST”的逻辑，改为展示层预览 + 真实请求放行 | 高（体验核心，需充分测试） |
| 同上 | `loadFullChatInBackground`（约 3702-3909） | 改为预览替换 + 复用/局部更新 + 补楼锚定 | 高 |
| 同上 | `__stNsReloadCurrentChatFromServer`（约 3572-3700） | 改 diff 局部更新 + 锚点恢复 | 中 |
| 同上 | 保存包装（约 4194-4262） | 附加 `X-ST-NS-Chat-Base`；`stale_base` 合并重试 | 中 |
| 同上 | `__stNsChatRevMap` 相关 | 增加 `__stNsChatBaseMap` 及所有更新点；worker 回传 base | 低 |
| 同上 | `applyLastChatPreviewEarly`（约 7241-7289）、`installInstantLastFloor`（约 1871-2260） | 与预览层/补楼统一 | 中 |
| 同上 | 保存锁/尾片探测（`pendingFullLoad` 锁、`isTailSliceSave`、`tailOnlyCorruptedKey` 等） | 降级为界面提示或删除 | 中（删代码需回归） |
| `st-native-smooth/stream-resume-client.js`（手机版 f3b09483 为基线） | `finalizePendingRawJob`（约 1097-1255）、`chat_persisted` 处理（约 910-970） | 带 `baseHash`；409 重载重试；更新 baseMap | 中 |
| `st-native-smooth/style.css` | 约 200-240（content-visibility 规则） | 增加占位节点 `.st-ns-floor-skel` / Tier 1 / HUD / `html[data-st-ns-anchor-manual="1"] #chat{overflow-anchor:none}` 样式；`#show_more_messages` 在分层渲染开启时隐藏 | 低 |
| `st-native-smooth/index.js` | `installInstantLastFloor` / `maybeAutoLoadOlder`（约 1871-2260） | 删除 `showMoreMessages` 回填循环；改为“全量后铺占位 + 帧预算升级调度 + 捕获阶段接管 `#show_more_messages` 点击 + supersede MutationObserver + `MORE_MESSAGES_LOADED` 防抖派发”；`smartTruncationCount`/`autoLoadOnScroll` 语义重定义 | 高 |
| 同上 | `installScrollOptimizer`（约 1464-1846，含 `mesHeightIo`、`__stNsGetAnchorForLoad/Apply`） | 锚点原语统一为 `__stNsAnchor`；`findAnchorAtViewport` 支持占位节点；`mesHeightIo` 仅 Tier 2、`rootMargin` 600→1200px；升级前清 `data-st-ns-cv`/intrinsic-size，升级后同帧量高锚定；触摸中不升级视口上方 | 高 |
| `docs/chat-save-mechanism.md` | 新增 | 面向用户的保存机制说明 | 无 |
| `st-native-smooth/index.js` | 顶部 `PLUGIN_BUILD` 常量；所有缓存读写（尾楼/海报/CSS 快照/核心预取） | 增加版本戳与 `schema` 字段；旧缓存自动忽略并重建（6.8） | 低 |
| 同上 | `installAnimatedBgOptimizer`（约 7474-10164）：`saveCurrentPosterFrame`、`captureCompanionPoster`、`bindActiveVideoEvents`、`syncBootLock`、`applyPlaylistPosterToBg1`、启动分支（10099-10163） | V1 服务端海报时间校验；V2 伴侣模式周期刷新 + `max(compCache.time, progressMap)`；V3 单次抓帧；V4 海报 key 加文件身份；V5 `effectiveBg` 快照统一判定；V6 统一带 `?v=` URL；V7 settings 只存短 URL | 中（视频主路径，需真机回归） |
| 同上 | `applyVideoFitAndRotation` / `setBlurFill` / `grabFrameFromVideoElement` / `prewarmNextVideoElement` / `window.resize`（7770-7792、8534-8625） | P1 resize 防抖 + 复用模糊帧；P2 预模糊小图；P3 预热只 fit 一次且生成中暂停；P5 复用 canvas + 8×8 采样；P8 扩展名探测缓存 | 低中 |
| 同上 | `recordCurrentChat` / `installNativeBgCompanionTabs` / `pollAcuPet` / `applyBodyFlags` / `installCdnLocalCache` / `installTailCacheInstantLoad` 保存锁分支 | 补齐 `settings.enabled` 门控与关闭清理（6.7） | 低 |
| `st-native-smooth/stream-resume-client.js` | `installStreamResumeClient`（约 1391） | `isKeepAlive` 增加 `settings.enabled !== false` 判断；`X-ST-NS-Client: 2` 头 | 低中 |
| `plugins/st-native-smooth-server/index.js` | SSR 注入（约 820-853）、`/status`、`/css-snapshot`、`/video-poster-sync`、`/latest-video-poster`、`chatSaveCliffGuardMiddleware` | SSR/早脚本读取 `settings.json` 的 `enabled`/`cssSnapshot` 决定是否注入；snapshot 加 `pluginVersion` 校验；`/status` 返回 `build`/`capabilities`；`casRequireBase` 仅对 `X-ST-NS-Client: 2` 强制；海报条目加 `mode/posterKey/time` 校验字段与统一 `?v=` | 中 |
| `plugins/st-native-smooth-server/chat-store.js` | 新增 `getLineIndex(filePath)` / `readChatRange(filePath, start, end)` | 行偏移索引缓存（按 `path+mtimeMs+size` 失效，与 `/chat-tail` 总楼层扫描合并）+ 按段读原始 JSONL 行 | 低（只读函数） |
| `plugins/st-native-smooth-server/index.js` | 新增 `POST /chat-range`（`/chat-tail` 附近，约 2068） | 只读按段取历史：路径/范围校验、默认 `slim=1` 裁剪字段 / `raw=1` 原始 JSONL、`X-ST-NS-Chat-Base` / `Total-Count` / `Range-Start/End` 头、`no-store`、单次响应上限 8MB、群聊路径支持 | 低中（新只读接口） |
| 同上 | `chatSaveCliffGuardMiddleware` / `/api/chats/save` 创建模式（或新增 `/chats/create-copy`） | 目标文件不存在时无 base 创建（独占 `wx` / tmp+link，绝不覆盖）；已存在 → 409 `file_exists`；副本 header 新 `integrity` UUID；返回 `{fileName, baseHash}` | 中（写路径，需测试） |
| `st-native-smooth/index.js` | 尾楼缓存拦截块 / 预览层 / 占位调度器（约 3560-4140、1871-2260） | 预览期用 `totalCount` 铺 Tier 0 占位；新增 `/chat-range` 取段客户端（并发 ≤2、`AbortController`、LRU 预览缓存、base 校验、旧后端静默降级）；Tier 1P 渲染与真 `.mes` supersede | 中 |
| 同上 | 保存包装 / 409 处理（约 4194-4262） | 区分“纯尾部追加”与“旧楼层修改”；非追加冲突弹出三按钮确认框（新建副本聊天 / 刷新楼层 / 取消）：新建副本调用创建接口并 `openCharacterChat` 自动切换、更新 baseMap/尾楼缓存；刷新楼层走局部 diff 重载并保留输入框草稿；取消留在当前页；`conflictDialog` 开关 | 中 |
| 同上 | 同源 fetch 包装（保存类，新增，v0.7） | 对所有同源 `/api/chats/save`（含鱼忆直写、故事神谕/分幕联动新建、酒馆助手 `setChatMessages`、鸡尾酒+ `/fast/chats-save` 快路径透传）自动附加 `X-ST-NS-Chat-Base`（取当前聊天 baseMap，未知则不附加）；任何成功保存响应头回传的新 base 都更新 baseMap（R2） | 中（影响所有保存调用方） |
| 同上 | 新增事件桥（v0.7） | 监听 `MESSAGE_DELETED`/`MESSAGE_UPDATED`/`MESSAGE_SWIPED`/`MESSAGE_EDITED`/`CHARACTER_MESSAGE_RENDERED`（`'extension'` 来源）：删楼后按 `chat[]` 重建/校正占位与 `data-st-ns-mesid` 并重算 HUD/锚点；目标楼层仍是占位时按需升级为 Tier 2 真 `.mes`（R3）；`CHAT_CHANGED` 重活期间 `__stNsChatSyncing` 置位，暂停 Tier 2 升级与 `/chat-range`（R6） | 中 |
| 同上 | 冲突刷新 / 副本切换完成路径（v0.7） | 更新 `chat[]`/`chat_metadata`/baseMap 后派发一次 `CHAT_CHANGED`（带内部标记防重入），让鱼忆/数据库/故事神谕重新同步状态（R5） | 中 |
| 同上 | 新增冲突确认弹窗组件 | 基于酒馆 `Popup` 实现三按钮弹窗与差异摘要；期间保持保存/发送锁 | 低中 |
| 同上 | `DEFAULT_SETTINGS` / 设置页 | 新增 `previewRangeFetch`、`conflictDialog`（均默认开） | 低 |
| `st-native-smooth/style.css` | 占位样式区（约 200-240） | Tier 1P 文字层样式（`[data-st-ns-tier="1p"]`）与“同步中/预览”轻提示 | 低 |
| `docs/chat-loading-safety-refactor.md` | 本文档 | 4.4 预览期按段取历史、4.5 409 冲突处理与冲突副本（含弹窗交互）、4.6 竞品做法参考、6.2/6.3/6.4/6.5.2 修订；v0.7 新增 6.9 记忆/数据库扩展兼容性审计（R1–R7） | 无 |

---

## 8. 安全论证（威胁模型）

| 威胁 | 现在 | 改造后 |
|---|---|---|
| 尾楼残片覆盖（本次事故） | 靠锁 + 指纹启发式 + 后端规则（已补 force） | 预览不进 `chat[]`，残片不可能被保存；即使伪造请求，无 baseHash 或 base 不符 → 409 |
| 旧全量覆盖新进度（另一页签/设备/定稿先写） | rev 弱版本号，`force` 跳过，启发式会当成“合法删楼”放行 | baseHash 不符 → 409 `stale_base`，不写 |
| 并发写交错 | 无锁 | 进程内按文件互斥 + 写前复验 |
| 插件直写无备份 | 无备份 | `commitChatFile` 写前快照 |
| 开机恢复裸写 | 无锁无快照 | 同样走 CAS + 快照 |
| 崩溃中断写盘 | tmp + rename | 保留 tmp + rename，另加快照 |
| 加载期间保存 | 前端锁 | 预览层下 `chat[]` 本就真实；另有界面锁 + baseHash 缺失服务端拒绝 |
| 同页扩展持有效 base 写坏内容 | 可写坏 | 同样可写坏（与酒馆原生一致），靠快照回滚 |
| 慢网预览期读到旧/混合内容（v0.5） | 无 | `/chat-range` 与全量 get 都带 `X-ST-NS-Chat-Base`；range 响应 base 与预览基准不符即丢弃；预览内容永不进 `chat[]`、不产生可写 baseHash；全量到达后以真 `.mes` 与内容 hash 为准 |
| 冲突副本覆盖已有聊天（v0.5） | 无 | 创建模式仅允许目标不存在时独占写入（`wx`），存在即 409 `file_exists`；路径校验限定当前用户角色目录；原文件全程不动 |

**残余风险（与酒馆原生相同）**：内容构建 bug、页面内持有有效 base 的代码写坏内容、磁盘故障。

---

## 9. 兼容、降级与回滚

- 旧 `X-ST-NS-Chat-Rev` 响应头与校验保留一个版本周期，便于回滚。
- 新增设置项（建议）：
  - `previewLayerEnabled`（默认开）：展示层预览开关，关闭后回到酒馆原生加载；
  - `casRequireBase`（默认开）：服务端是否强制要求 baseHash；
  - `tieredRendering`（默认开）：占位 + 分层升级渲染开关，关闭后回退旧的 `showMoreMessages` 回填路径（用于 A/B 与问题排查）；
  - `previewRangeFetch`（默认开，v0.5）：预览期上滑按段取历史（关闭后预览期只显示 Tier 0 占位，不发 `/chat-range`）；
  - `conflictDialog`（默认开，v0.6）：409 非追加冲突时弹出三按钮确认框（新建副本聊天 / 刷新楼层 / 取消）；关闭时退化为 toast 提示重载并保留输入框草稿。
- 回滚：部署前备份旧插件文件到手机 `~/st-fix-backup-3/`；回滚时恢复文件并重启酒馆。
- **更新方式（v0.4 新增）**：用户侧更新流程保持"更新前后端文件 + 重启酒馆"，**不需要手动清样式快照/尾楼缓存/海报缓存/CDN 缓存**；版本戳与 `schema` 自动失效旧缓存（6.8）。前后端可独立升级：旧前端 + 新后端时 CAS 不强制的兼容窗口由 `X-ST-NS-Client` 控制；新前端 + 旧后端时按 `/status` 能力声明自动降级。
- **总开关（v0.4 新增）**：`enabled=false` 时关闭全部优化/增强/UI（含早脚本、SSR 注入、视频系统、断点续传保活、伴侣页签、ACU 轮询等，见 6.7），但**不关闭**数据安全守卫（断崖/尾片/integrity 规则、CAS、写前快照）。

---

## 10. 测试计划

### 10.1 后端 CAS（扩展现有 `guard-test.mjs`，目标 ≥ 20 条）

1. 正确 base 保存成功并返回新 base；
2. 旧 base 保存 → 409 `stale_base`，磁盘不变；
3. 旧 base + `force: true` → 409，磁盘不变；
4. 5 楼残片 + `force: true` → 409，磁盘不变；
5. 幂等重复保存（内容 hash == 磁盘）→ 200；
6. 并发两个请求同一 base → 一个成功一个 409；
7. 定稿带正确 base → 成功 + 快照生成；错误 base → 409；
8. 定稿冲突重载后新 base 重试成功；
9. 开机恢复生成快照且内容正确；
10. 群聊 get/save 走同样 CAS；
11. 64MB 聊天保存与 409 路径耗时、内存；
12. 删除/导入后 base 失效；
13. **创建模式（v0.5）**：目标不存在时无 base 创建成功并返回新 baseHash；目标已存在 → 409 `file_exists` 且原文件不变；副本 header 的 `chat_metadata.integrity` 为新 UUID、消息与传入 `chat[1..]` 一致；
14. **`/chat-range`（v0.5/v0.6）**：`slim=1` 返回字段齐全且与原始行对应；`raw=1` 返回的 `[start,end]` 段与全量 get 对应楼层逐字节一致；`X-ST-NS-Chat-Base` 与全量一致；文件被追加/改写后 base 变化且行索引重建；尾段反向扫描快路径与索引路径结果一致；越界/非法路径/未登录被拒绝；>50 楼截断；响应 >8MB 返回 413。

### 10.2 前端无感加载（Playwright）

1. MutationObserver 验证全量到达时尾楼 `.mes` 节点未被移除/重建（无闪屏）；
2. 记录全量前后 `scrollTop` 与视野首楼 `mesid`，断言一致（不跳顶）；
3. 全量后 1 秒内上方补齐可见楼层，锚定偏移误差 < 2px；
4. 预览阶段上滑到顶：出现占位提示，全量到达后锚定补楼，视野不跳；
5. 预览节点按钮不可交互；
6. `chat[]` 长度在任意时刻要么为上一聊天全量、要么为新聊天全量，从不为 5 条残片；
7. 其它扩展风格 `/api/chats/get` 调用返回完整数据；
8. 保存/定稿/广播后 baseMap 正确更新；
9. 模拟 409 `stale_base`：自动重载合并尾部新消息并保存成功；
10. **慢网预览期按段取历史（v0.5）**：CDP 节流全量 get（如 200KB/s），打开聊天后尾楼与全部楼层号立即可见；上滑时 `/chat-range` 返回后视口楼层显示 Tier 1P 文字（真实楼层号、无 `.mes`），滚动锚点偏移 < 2px；
11. **预览期 base 不一致（v0.5）**：range 响应 base 与预览基准不同 → 丢弃已取预览段，全量到达后以真 `.mes` 为准，无重复楼层；
12. **预览期不可写（v0.5）**：预览期上滑取段过程中 `chat[]` 始终不是预览数据、保存/发送被锁、不产生任何保存请求；
13. **非追加冲突弹窗（v0.5/v0.6）**：本页改 1 楼后模拟磁盘被另一写入者修改 → 保存 409 → 弹出三按钮弹窗且原文件 hash 不变；① 选“新建副本聊天”→ 生成 `原名 - 冲突副本 #1 - YYYYMMDD-HHmmss.jsonl`，内容 = 本地版本、`integrity` 为新 UUID、`main_chat` 为原名，页面自动切换到副本且可正常继续保存；② 选“刷新楼层”→ 不生成副本，当前聊天局部刷新为磁盘最新版本，输入框草稿保留；③ 选“取消”→ 页面不变、无新文件，再次保存仍弹窗；关闭 `conflictDialog` 时只提示重载且不生成文件。

### 10.3 快速上滑渲染（Playwright + CDP，CPU 4x/6x 降速模拟手机）

1. 快速 fling 上滑 100 楼：帧间隔统计、长任务（>50ms）次数、空白帧数；
2. fling 期间每楼可见“楼层号 + 文本预览”，无整屏空白；
3. fling 中上方插入/升级后锚点漂移 < 2px，楼层 HUD 与实际视野首楼一致；
4. 停止滚动后 200ms 内可见楼层完成 Tier 2（图片/iframe）升级；
5. 预览楼层号（如 #653）与全量后一致，无编号跳变；
6. **扩展/协同回归（v0.3 新增）**：
   - `#chat > .mes` 数量始终等于“真渲染楼层数”，占位节点不带 `.mes`；
   - 外部直接调用 `showMoreMessages(2)`（如 `/messages` 跳楼）不产生重复楼层，占位被真 `.mes` 正确取代；
   - 升级后的 ```` ```html ```` 楼层在 JS-Slash-Runner 下正常挂载 iframe（非原始代码块），且 `MORE_MESSAGES_LOADED` 派发次数为“每批 1 次”而非每楼 1 次；
   - 已访问过的 Tier 2 楼层回滑不空白、不重建、iframe 不重载；
   - 编辑楼层、Swipe、删除楼层、发送/生成/定稿期间占位与升级不干扰 `.last_mes`；
   - 关闭 `tieredRendering` 后回退到旧回填路径行为一致。
7. **预览期升级衔接（v0.5）**：慢网下预览期上滑看到 Tier 1P 文字 → 全量到达瞬间可见区升级为 Tier 2 真 `.mes`，不闪屏、不跳顶、不重复楼层，JS-Slash-Runner 只挂载一次 iframe。

### 10.4 视频/背景一致性、总开关与更新（v0.4 新增）

1. **V1**：本地 `meta.time=300s`，服务端 `latest-posters.json` 仍为 `time=120s` → 启动后显示的应是本地 300s 海报，且续播点为 300s；服务端 `time=300s` 时才采纳服务端海报；
2. **V2**：伴侣模式播放 60s 后模拟崩溃（不触发 pagehide）→ 重启续播点 ≥ 崩溃前 30s 内，且海报与续播点时间差 ≤ 2s；
3. **V5**：播放列表为空/全部失效 → 启动不显示旧 playlist 海报（或按确认的黑底占位策略），不出现"旧视频画面 + 原生背景"混切；
4. **effectiveBg**：分别构造 playlist/companion/native/无海报/总开关关闭 5 种状态，检查首帧前 `<html>` 上的 `data-st-ns-playlist-boot` 与 `--st-ns-playlist-poster` 是否符合 6.6.3 规则；`<head>` 早脚本与模块级判定结果一致；
5. **性能 P1–P3**：连续 resize 20 次，统计 `grabFrameFromVideoElement` 调用次数（应 ≤ 2）；`blur_fill` 下检查 `#st_ns_bg_blur_fill` 为小尺寸预模糊图；预热期间 `applyVideoFitAndRotation` 仅调用 1 次且无抓帧；
6. **总开关**：`enabled=false` 后逐项验证——无 `#st_ns_ssr_css`/早脚本注入（刷新后）、无伴侣页签、无 ACU 轮询请求、无 keepAlive 拦截、无 `last-active-chat` 上报、`#chat` 无任何 `data-st-ns-*` 残留、视频恢复酒馆原生背景、播放器条隐藏；**同时**发送旧版/残片保存仍被安全守卫 409 拦截；
7. **零操作更新**：构造旧版本 CSS 快照/尾楼缓存/海报缓存 → 替换为新版本文件并重启 → 首次打开不报错、旧快照被忽略并后台重建、聊天数据不丢；仅更新后端（旧前端）时保存不被 409 误杀；仅更新前端（旧后端）时自动走旧回填路径。

### 10.5 记忆 / 数据库类扩展兼容性测试（v0.7 新增）

环境：手机（`shujuku` 2.1.7 + `story-oracle` + `lorecodex` + `actlink` + `hide` + `ST-BaiBai-Inkwell`，**无 fish-memory**）；PC（`fish-memory` 1.2.0 + `shujuku` 2.1.2 + `lorecodex` + `story-oracle`）。测试聊天：≥ 659 楼长聊天 + 短聊天。

1. **R1 读接口全量**：打开聊天时抓包，`/api/chats/get`（及群聊 get）对酒馆与所有扩展始终返回完整 `chat[]`；预览期 `/chat-tail`、`/chat-range` 响应带 `X-ST-NS-Preview-Only: 1`；扩展读取后回写的数据与全量一致，无残片；
2. **R2 base 注入**：鱼忆/数据库保存请求携带 `X-ST-NS-Chat-Base`；正确 base 保存 200 且响应头新 base 更新 baseMap；手动构造错 base → 409 `stale_base` 且磁盘不变；故事神谕/分幕联动新建聊天文件（目标不存在）无 base 创建成功，`force:true` 也放行，目标已存在时 409 `file_exists`；`enabled=false` 时注入与 CAS 仍生效；
3. **R3 占位与外部 DOM**：慢网预览期（Tier 0/1P 占位）由数据库执行“撤销楼层”（删 `.mes` 并重编号后续 `.mes`）→ 占位与 `data-st-ns-mesid` 按 `chat[]` 校正，HUD/锚点/楼层号正确；数据库 `refreshMessageBlock_ACU` 对占位楼层调用 `updateMessageBlock` → 不报错，随后 `MESSAGE_UPDATED` 触发该楼升级为 Tier 2 且 `retrieveDisplayedMessage` 能读到 `.mes_text`；隐藏助手切换 `is_system` 后升级楼层带隐藏态；
4. **R4 事件**：升级批次 `MORE_MESSAGES_LOADED` 每批 1 次（非每楼 1 次）；鱼忆/数据库/LoreCodex 未因此重复保存或报错；
5. **R5 冲突后自愈**：鱼忆/数据库保存触发 409 → 弹窗只出现一次；选“刷新楼层”或“新建副本”后 `CHAT_CHANGED` 被派发一次，鱼忆 `chat_metadata.dwm` 与数据库 SQLite/容器状态与新 `chat[]` 一致，无重复水合报错；
6. **R6 重活让路**：`CHAT_CHANGED` 后 1 秒内数据库 SQLite 水合/向量预热期间，Tier 2 升级与 `/chat-range` 暂停，无长任务叠加导致掉帧；空闲预取在约 600ms 后恢复；
7. **R7 全流程回归**：上滑、编辑、删除、撤销楼层、发送、生成、定稿、切聊天、新建分支各跑一遍，逐项核对鱼忆 `dwm` revision/回读、数据库 strict 保存回读、LoreCodex/故事神谕/柏宝砚/分幕联动功能正常，聊天文件字节与预期一致；
8. **联合审计项（⚠️ 待定，见问题 23）**：安装鸡尾酒+ 时验证 `/fast/chats-save` 快路径是否保留/转发 `X-ST-NS-Chat-Base` 并最终经过 CAS；安装柏宝箱时验证其 `chat_truncation=10` 强制与 `chat_truncation=2` 的优先级、fetch 包装是否丢弃自定义头；两者均需在 CAS 与预览层全开下回归保存正确性。

---

## 11. 开放问题（待讨论确认）

> **状态（2026-12-16 收口）**：26 项已全部按建议处理完毕（18 项前期已落地，本轮补齐 6 项部分完成 + 2 项未做 + 2 项按“接受现状”确认）：
> - **#1 写前快照节流**：`chat-store.js` 新增 `DEFAULT_SNAPSHOT_MIN_INTERVAL_MS = 10s`，同一文件 10s 内只写一份写前快照（`lastSnapshotAtByFile` 按 `snapshotDir|filePath` 记录；`commitChatFile` 透传 `snapshotMinIntervalMs` 可覆盖）；配额（20 份 / 512MB）不变；单测 `chat-store.test.cjs` 11/11 通过（新增“10s 内同一文件只写一份写前快照”用例）。
> - **#3 预览期空闲预取**：`stNsPreviewStart` 绑定观察者后 600ms 启动 `prefetchTimer`，预览仍激活且未在同步时对尾楼上方紧邻的一段（`segStart + 10`，即 `[missing-1]` 所在 20 楼段）发起一次 `/chat-range`；`stNsPreviewCleanup` 清理定时器。
> - **#6 兼容期**：按建议保留 2 个发布版本周期，`casRequireBase` 仅对 `X-ST-NS-Client: 2` 强制（现状即如此，无代码改动）。
> - **#10 设置语义**：`autoLoadOnScroll` 文案改为“滚动时按需升级占位楼层”，`smartTruncationCount` 改为“空闲预热完整楼层预算”（选项 15/25/40/60 楼，默认 25），并同步说明文字。
> - **#19 冲突副本清理**：新增后端 `POST /api/plugins/st-native-smooth-server/conflict-copies/cleanup`（`olderThanDays` 默认 7，范围 0–3650，只匹配 ` - 冲突副本 #N - YYYYMMDD-HHmmss.jsonl`，扫描单聊与群聊目录，返回 `{ok, olderThanDays, scanned, deletedCount, keptCount, deleted[≤100]}`）；设置页新增“清理 7 天前的冲突副本”按钮（确认后调用并 toast 结果）；仍不做自动删除。
> - **#20 预览期内容**：`stNsPreviewText` 把 `<img …>` 与 `![…](…)` 替换为 ` [图片] ` 占位文字（其余仍为纯文本，全量到达后升级完整 `.mes`）。
> - **#23 优化类扩展联合审计**：核对 `cocktail-plus` 的 `/api/plugins/cocktail-plus/fast/chats-save` 快路径——`makeRequestContext` 的请求头白名单只保留 `authorization/cookie/x-csrf-token/content-type/accept/user-agent`（+`x-cocktail-plus`），响应头只回传 `content-type`，因此前端注入的 `X-ST-NS-Chat-Base` 会被丢弃、响应里的新 base 也不会回传（`noop` 模式还会返回合成 200），CAS 在该快路径上不生效；不修改其源码，改为在设置页检测到 `cocktail-plus`（或 `third-party` 扩展设置）启用时显示黄色警告 `#st_ns_ext_compat_warn`（说明快路径与安全层不兼容、建议关闭快路径），并保留 `/fast/chats-save` 的 base 注入以便其未来放行请求头即自动生效。柏宝箱的 `chat_truncation=10` 强制与 fetch 包装仅作用于 `/api/chats/get`、`/api/chats/group/get` 与输入框 id，与 CAS 无冲突。
> - **#26 `CHAT_CHANGED` 重派发**：按建议接受扩展在 `CHAT_CHANGED` 中多一次 `/api/chats/get` 全量读（R1 保证正确），不加内部重入标记。

1. **写前快照策略**：每次写入前复制旧文件（64MB 约 0.2s），每聊天保留多少份？（建议 20 份，并加单聊天快照总大小上限 512MB，超过先删最旧；沿用酒馆 10s 节流）
2. **409 冲突处理与冲突副本（v0.6 已确认）**：纯尾部追加自动合并重试一次；改楼/删楼/分支/swipe 等旧楼层修改冲突**不自动合并**，弹出三按钮确认框——“新建副本聊天”（命名 `原名 - 冲突副本 #N - YYYYMMDD-HHmmss`，创建后自动切换到副本）、“刷新楼层”（局部刷新为磁盘最新，不保留静默备份、仅保留输入框草稿）、“取消”（留在当前页不保存）。原聊天磁盘文件全程不被覆盖。
3. **慢网预览期按段取历史（v0.6 已确认，见 4.4）**：按建议实现——默认按需取（视口 ± 半屏，按 20 楼对齐，单次 20 楼，并发 ≤2）+ 预览稳定后空闲预取尾楼上方 1 段；不做“从尾楼向上全自动逐段预取整篇聊天”；`slim=1` 为默认（只返回 `mes/name/is_user/send_date/swipe_id`），`raw=1` 保留原始 JSONL 行供测试/一致性校验。
4. **预览节点来源**：优先 DOM 快照（现有代码，最快）还是从尾楼消息 JSON 用酒馆渲染函数生成（更一致）？建议先 DOM 快照 + 回退消息渲染。
5. **`stream-resume-client.js` 版本基线**：以手机运行版 f3b09483 为基线合并手机未提交改动，是否确认？
6. **兼容期**：旧 `X-ST-NS-Chat-Rev` 保留多久？（建议保留 2 个发布版本周期，`casRequireBase` 仅对 `X-ST-NS-Client: 2` 强制）
7. **Tier 2 升级策略**：滚动空闲 120ms 后立即升级可见楼层到完整内容（含 iframe），还是再加一个“仅慢速滚动时升级”的开关？（建议默认 120ms 空闲即升级）
8. **楼层 HUD 形式**：只显示 `#653 / 658` 小徽标，还是附带“点击输入楼层跳转”和滚动条刻度？（建议先做小徽标 + 点击跳转）
9. **占位铺设策略（v0.3 新增）**：全量到达后一次铺满 `[0, firstRealMesid)` 全部占位（658 楼约 650 个轻节点，分帧 ≤8ms），还是每帧只铺 200 个、滚近顶部再补？（建议一次铺满分帧完成，滚动条长度从第一帧起就准确；超大聊天 >5000 楼再分块）
10. **`smartTruncationCount` / `autoLoadOnScroll` 设置语义（v0.3 新增）**：`smartTruncationCount` 改为“首屏/空闲预热升级到 Tier 2 的楼层数预算（默认 25）”，`autoLoadOnScroll` 改为“滚动时按需升级占位楼层”开关；还是保留旧含义仅对回退路径生效？（建议按新语义并在设置页改文案）
11. **占位节点文本量（v0.3 新增）**：Tier 0 预览 200 字、Tier 1 纯文本 2000 字，是否需要可配置？（建议先固定常量，设置页暂不暴露）
12. **扩展通知事件（v0.3 新增）**：升级批次结束派发 `MORE_MESSAGES_LOADED` 是否可接受（会触发前端助手重新同步 iframe，也会触发其它监听该事件的扩展）？还是仅当升级楼层含 ```` ```html ```` / iframe 时派发？（建议按批防抖派发，实测前端助手与数据库扩展行为后再定）
13. **视频一致性修复范围（v0.4 新增）**：V1/V2 必修；V3–V7 是否同批修？（建议全修，均为小改；V4 文件身份需要确认 SMB/Web 能否稳定取到 size/mtime）
14. **无海报时首屏占位（v0.4 新增）**：确定要播视频但尚无任何静止帧时，是否用纯黑底占位代替酒馆壁纸，彻底消除"先 native 再切"？（建议是；酒馆原生背景模式仍正常显示壁纸）
15. **视频性能项范围（v0.4 新增）**：P1–P3（resize 防抖/预模糊小图/预热只 fit 一次）优先；P4–P8 是否同批？原生动画背景的 8 秒静图期（P7）是否改成"首屏 settle"触发？
16. **总开关语义（v0.4 新增）**：`enabled=false` 时是否保留数据安全守卫（断崖/尾片/integrity 规则、CAS、写前快照）？建议保留（安全常开，总开关只关优化/增强/UI）；若希望总开关连安全守卫一起关，需要明确承担数据风险
17. **总开关生效方式（v0.4 新增）**：关闭后早脚本/SSR 注入需要"刷新页面 + 后端读 settings.json"才完全停用（当前页立即停用前端所有优化器）；是否接受？（建议接受）
18. **更新兼容策略（v0.4 新增）**：是否接受"前后端同版本发布 + `PLUGIN_BUILD` 版本戳自动失效缓存"（用户无需清任何缓存）？是否要求前后端可独立升级（需要 `X-ST-NS-Client`/`capabilities` 兼容窗口，成本略增）？（建议两者都要）
19. **冲突副本清理策略（v0.5 新增）**：副本不自动删除；是否需要在设置页提供“冲突副本保留上限/一键清理旧副本”？（建议先不做自动清理，toast 提供删除入口即可）
20. **预览期 Tier 1P 内容范围（v0.5 新增）**：预览期只显示纯文本（不渲染图片/iframe/表格/正则），是否接受？图片是否显示占位（如“图片”提示）或懒加载缩略图？（建议纯文本 + 图片占位文字，全量到达后升级完整 `.mes`）
21. **定稿 409 不走冲突弹窗（v0.6 新增）**：`/gen-finalize-message` 409 仍自动重载取新 base 后按 jobId 去重重试（上下文已变则丢弃并 toast 提示），不弹“刷新/副本”框，是否接受？（建议接受：AI 回复尚未写入，走副本会造成副本多一条原聊天没有的回复）
22. **纯尾部追加冲突是否静默合并（v0.6 新增）**：本地仅尾部追加、磁盘有新内容时，自动合并并 toast 轻提示“已合并其他设备的新消息”（建议），还是也弹窗让用户确认？
23. **优化类扩展联合审计（v0.7 新增）**：鸡尾酒+ 的 `/fast/chats-save` 快路径与柏宝箱的 fetch 包装/`chat_truncation=10` 强制，是否按“fetch 包装对 `/fast/chats-save` 同样注入 base + 不改它们源码，仅联合验证”处理？若其重建请求丢弃自定义头或绕过 CAS，是否允许在其面板中提示“与安全层不兼容，建议关闭快路径”？（建议：先联合验证，必要时仅对 `/fast/chats-save` 注入 base 并保留 `originalPath` 回退）
24. **占位楼层收到 `MESSAGE_UPDATED` 是否立即升级 Tier 2（v0.7 新增）**：数据库 `refreshMessageBlock_ACU`/酒馆助手 `refreshOneMessage` 更新占位楼层后，是否立即按 `chat[i]` 升级该楼为真 `.mes`（建议：是，仅目标楼、受 `__stNsChatSyncing` 门控），还是等滚动到视口再升级（会导致扩展读不到 `.mes_text`）？
25. **安全层不受总开关影响（v0.7 新增）**：R2 明确 base 注入、CAS、写前快照、创建模式始终开启（即使 `enabled=false` 或 `casRequireBase=false` 时旧客户端仍走规则 1/2 兜底），是否确认？（建议确认：安全层与优化层解耦）
26. **`CHAT_CHANGED` 重派发防重入（v0.7 新增）**：冲突刷新/副本切换完成后由插件派发一次 `CHAT_CHANGED`，带内部标记避免扩展重活二次触发；数据库在 `CHAT_CHANGED` 中再次调用 `/api/chats/get` 全量（R1 保证正确），是否接受多一次全量读（建议接受，或仅在 `chat_metadata` 变化时派发）？

---

## 12. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v0.1 | 2026-12-15 | 初稿：审计现状、提出展示层预览 + 版本哈希 CAS + 写前快照 + 无感补楼方案 |
| v0.2 | 2026-12-15 | 新增 6.4 快速上滑与离屏渲染优化：三层渐进渲染、快速滑动文字层、楼层 HUD、滚动中锚定；补充测试与开放问题 |
| v0.3 | 2026-12-15 | 结合全部现有优化项做协同/冲突审计（6.5）：占位节点改为非 `.mes` + supersede 规则；Tier 2 永不降级/不销毁；`content-visibility` 仅 Tier 2 且升级时清/重测、`rootMargin` 放宽到 1200px；锚点统一为 `__stNsAnchor`、不全局禁用 `overflow-anchor`、触摸中不升级视口上方；`smartTruncation`/`autoLoadOnScroll` 语义重定义；补充扩展回归测试、A/B 指标与开放问题 9-12 |
| v0.4 | 2026-12-15 | 新增 6.6 视频/背景子系统审计（V1–V7 一致性修复、`effectiveBg` 启动快照、P1–P8 性能项）、6.7 功能项优化覆盖与总开关矩阵（7 处总开关缺口与补齐方案）、6.8 版本化缓存与零操作更新（`PLUGIN_BUILD`、`schema`、`X-ST-NS-Client` 兼容窗口）；更新文件清单、10.4 测试、开放问题 13-18 |
| v0.5 | 2026-12-15 | 新增 4.4 慢网预览期服务端按段取历史（`/chat-range`、行偏移索引缓存、base 一致性、Tier 1P 预览文字层、预览期 Tier 0 占位）；新增 4.5 409 冲突处理矩阵与“冲突副本”（纯尾部追加自动合并，改楼/删楼/分支/swipe 另存为新聊天文件，创建模式独占写）；修订 4.1/4.3/6.2/6.3/6.4/6.5.2-C9、文件清单、威胁模型、设置项、测试与开放问题 2/3/19/20 |
| v0.6 | 2026-12-15 | 确认 4.5 冲突交互：三按钮弹窗（新建副本聊天 / 刷新楼层 / 取消）、副本创建后自动切换、命名 `原名 - 冲突副本 #N - YYYYMMDD-HHmmss`、刷新不留静默备份仅留输入框草稿；确认 4.4 按需取段 + 空闲预取 1 段 + `slim=1` 默认；新增 4.6 竞品做法参考（ChatGPT Branch、LibreChat Fork、SillyTavern Branch/Checkpoint、云端 LWW、同步盘 conflicted copy）；更新设置项 `conflictDialog`、文件清单、测试、开放问题 21-22 |
| v0.7 | 2026-12-15 | （实现批次 1）新增 §13 实现进度：后端 chat-store.js / CAS 中间件 / 创建模式 / `/chat-range` / 定稿 CAS / 快照 / `chat_persisted` baseHash；前端 baseMap + 全局 base 注入 + 409 冲突弹窗（三按钮/副本/刷新/取消）+ `conflictDialog` 开关 + 续传客户端 base 同步；单测 10/10 通过。新增 6.9 记忆/数据库类扩展兼容性审计：鱼忆 fish-memory、数据库 shujuku、LoreCodex、故事神谕 story-oracle、柏宝砚 BaiBai-Inkwell、分幕联动 actlink、隐藏助手 hide 接入方式总表与结论；兼容规则 R1–R7（读接口全量、全局 base 注入 + 创建模式、占位节点与外部 DOM 操作/删楼重编号/按需升级、`MORE_MESSAGES_LOADED` 批派发、409 后 `CHAT_CHANGED` 自愈、`CHAT_CHANGED` 重活让路、兼容验证）；标注柏宝箱/鸡尾酒+ 为 ⚠️ 待联合审计；补充文件清单（fetch 包装、事件桥、冲突后重派发）、10.5 兼容性测试、开放问题 23-26 |
| v0.8 | 2026-12-15 | （实现批次 3）三层渐进渲染完整版落地（Tier 0/1/2 占位 + 帧预算调度器 + `smartTruncationCount` 预算语义 + 空闲预热 + HUD/跳楼 + `__stNsAnchor` 统一锚点 + `MORE_MESSAGES_LOADED` 批派发 + 预览期 tiered 卸载 + 占位铺设性能修复）；视频 V1–V7 / P1–P8 与 `effectiveBg` 启动快照落地；`/chat-range` slim 上限放宽到 48MB（单楼截断 4000 字）；真机测试发现并修复：占位铺设慢（前缀截断正则 + realIds Set + 单帧 160 节点上限）、`CHAT_CHANGED` 长同步阻塞 Tier 2（2.5s 门控窗口）、编辑态 `#chat:has()` 选择器失效（改根标记 `data-st-ns-editing`）、`restoreAnchorSnap` 仅在实际改写 scrollTop 时进入自身调整窗口、`stNsPreviewRequestRange` 的 `finally` 引用块内 `const key` 导致取段必抛 ReferenceError 且 `pending` 不清理；§13.3 标记完成 |
| v0.9 | 2026-12-16 | 真机回归修复（§13.4）：`stNsSyncGateActive` 改为整段 `__stNsChatSyncing` 期间为 true（恢复 R6 重活让路，取代 13.3 的 2.5s 门控窗口）；`installTieredRendering` 新增 `isLoadingCritical()`/`schedulePave()`/`__stNsOnChatSyncSettled` 钩子，同步/全量加载期间占位铺设与 Tier 2 预热全部让路、同步结束后恢复；`yieldFrame` 改 rAF 与 300ms 超时赛跑（后台不再冻结 `CHAT_CHANGED` 监听链）；空聊天（磁盘与本地均 0 楼）409 不再弹冲突框；冲突弹窗改 top-layer `<dialog>`（不受 ST 核心 `html { -webkit-transform: translateZ(0) }` 影响）+ 手机底部弹出 + safe-area + 内部滚动 + 不透明底衬；手机实测 64MB 658 楼加载恢复到 ~19s 内同步完成 |
| v0.10 | 2026-12-16 | 开放问题收口（§11 全部 26 项）+ 输入框键盘展开/收起卡顿根因修复（§13.5）：`content-visibility: auto` 在 24k 节点/24 条虚拟化楼层的 64MB 聊天上，输入框聚焦/键盘展开时触发 Chrome 邻近度重算同步连锁布局（22 次 × ~100ms = 2.3~3.4s 单任务阻塞），导致键盘 3s+ 才弹出且 BaiBai 的 100ms 延时 blur 超出 1500ms 直焦宽限而把输入框 blur 掉；改为 JS `IntersectionObserver` 双向切换 `data-st-ns-cv` + `content-visibility: hidden`（同一操作只剩 4 次布局 ~80ms）；同时修复 `:has()` 样式失效（`installHasSelectorOptimizer` 改写 CSSOM 选择器）与 `<html>` 上的瞬态 CSS 变量写入（`--st-ns-ime-lift` 改写到 `#form_sheld`、`--st-ns-textarea-max-h` 改写到 `#send_textarea`、viewport 同步按 rAF 合并） |

---

## 13. 实现进度（v0.7 第一批，2026-12-15）

> 说明：按文档开始落地，先完成后端安全核心与前端保存链路（可独立验证），展示层预览/分层渲染/按段取历史客户端等列为下一批。

### 13.1 已完成
- **后端 `chat-store.js`（新增）**：`getChatBaseHash`（sha256 内容哈希 + stat 缓存）、`getLineIndex`（行偏移索引）、`readChatRange`（50 楼/8MB 上限、slim/raw）、`commitChatFile`（CAS + 幂等短路 + 写前快照 + 原子写 + `wx` 独占创建）、快照配额（每聊天 20 份 / 512MB）。
- **后端 `index.js`**：
  - `PLUGIN_BUILD = '0.7.0'`，`/status` 返回 `build` 与 `capabilities`（cas/chatRange/creationMode/snapshot/casRequireBase/previewRangeFetch/conflictDialog）；
  - `fastChatGetMiddleware`：单聊/群聊 `/get` 响应统一带 `X-ST-NS-Chat-Base`；
  - `chatSaveCliffGuardMiddleware`：创建模式（目标不存在 → 独占 `wx` 创建，`force:true` 也放行；已存在 → 409 `file_exists`）；规则 1/2 保留；规则 3 改为内容哈希 CAS（base 一致放行；不一致但传入内容哈希==磁盘 → 200 幂等；否则 409 `stale_base` 带 `diskBase/diskMsgCount/appendOnly`，`force` 不豁免）；无 base 时保留旧 `X-ST-NS-Chat-Rev` 乐观锁；成功响应回传新 `X-ST-NS-Chat-Base` 与 `X-ST-NS-Chat-Rev`；
  - `/chat-range`（只读按段取历史：slim 默认，raw=1 原始对象；响应/请求头含 `X-ST-NS-Chat-Base`、`Total-Count`、`Range-Start/End`、`X-ST-NS-Preview-Only: 1`、`no-store`）；
  - `/chat-tail` 增加 `X-ST-NS-Preview-Only: 1` 与 `X-ST-NS-Chat-Base`。
- **后端 `stream-resume.js`**：`writeJobResultToJsonl` 与 `/gen-finalize-message` 改走 `commitChatFile`（写前快照 + 原子写 + 幂等）；定稿支持 `baseHash` 校验（不一致 409 `stale_base`）；`chat_persisted` 广播载荷新增 `baseHash`、`msgCount`；定稿响应回传 `baseHash` 与 `X-ST-NS-Chat-Base`。
- **前端 `index.js`**：
  - 新设置项 `previewLayerEnabled/casRequireBase/tieredRendering/previewRangeFetch/conflictDialog`（默认全开）；设置页新增“保存冲突弹窗”开关与“安全层常开”说明；
  - `__stNsChatBaseMap` 与 `stNsGetChatBase/stNsSetChatBase/stNsDeleteChatBase`；Worker/全量加载/安全重载/原生 get/保存响应/删除导入/`chat_persisted` 均同步 base；
  - 全局 fetch 包装：对所有同源 `/api/chats/save`、`/api/chats/group/save`（含 `/fast/chats-save`）注入 `X-ST-NS-Client: 2` 与 `X-ST-NS-Chat-Base`（调用方显式设置 base 时不覆盖），保留旧 rev 头；
  - 409 `stale_base`：`appendOnly` → 静默重载并 toast“已合并其他设备的新消息”；否则弹出三按钮弹窗「新建副本聊天 / 刷新楼层 / 取消」——副本命名 `原名 - 冲突副本 #N - YYYYMMDD-HHmmss`、新 integrity UUID、`main_chat` 指向原名、`wx` 创建后自动 `openCharacterChat` 切换；刷新走 `__stNsReloadCurrentChatFromServer` 保留草稿；取消留在当前页；
  - `stream-resume-client.js`：`chat_persisted` 同步 `baseHash` 到 baseMap。
- **测试**：`plugins/st-native-smooth-server/tests/chat-store.test.cjs` 10/10 通过（哈希、行索引、range 截断/越界、CAS 成功/旧 base/幂等/创建独占/并发、快照配额）；前后端 JS 语法检查通过。

### 13.2 第二批已完成（2026-12-15 续）
- 预览期占位与按段取历史：`stNsPreviewStart/End` 在尾楼预览期铺 Tier 0 占位（`div.st-ns-floor-skel[data-st-ns-mesid][data-st-ns-tier]`，非 `.mes`、无 `mesid` 属性），滚动到顶时按 20 楼对齐请求 `/chat-range`（并发 ≤2、base 不一致丢弃、旧后端静默降级），返回后升级为 Tier 1P 纯文本（2000 字）；真实 `.mes[mesid]` 出现时由 MutationObserver supersede 对应占位；全量到达/重载/失败/删楼时清理占位；`__stNsChatSyncing` 在 `CHAT_CHANGED` 派发期间置位，暂停取段；
- 事件桥：`MESSAGE_DELETED` 清理占位、`MESSAGE_UPDATED`/`CHARACTER_MESSAGE_RENDERED`/`USER_MESSAGE_RENDERED` 命中占位楼时按段取回该楼文本；
- 版本化缓存：`ST_NS_PLUGIN_BUILD='0.7.0'`、`ST_NS_CACHE_SCHEMA='v2'`，尾楼缓存 key 与 CSS 快照 key 带版本戳（旧缓存自动忽略）；`/status` 返回 build/capabilities；
- 总开关补漏：`stream-resume-client` `isKeepAlive` 检查 `enabled !== false`；`recordCurrentChat`、`installNativeBgCompanionTabs`、`pollAcuPet`、`prewarmCdnMemCache` 增加 `enabled` 门控；后端 SSR/早脚本按 `settings.json.enabled` 决定是否注入；
- 手机端基线合并：PC 仓库 `stream-resume-client.js` 已替换为手机运行版 f3b09483，并在其上加入 `chat_persisted` baseHash 同步、定稿 `baseHash` 校验/409 重载重试、`X-ST-NS-Client: 2` 头与成功响应 base/rev 同步；
- 样式：`style.css` 新增 `.st-ns-floor-skel` Tier 0/1P 样式。

### 13.3 第三批已完成（2026-12-15 夜）
- **三层渐进渲染完整版（`installTieredRendering`）**：
  - 占位 `div.st-ns-floor-skel[data-st-ns-owner="tiered"][data-st-ns-mesid][data-st-ns-tier="0|1"]`（非 `.mes`、无 `mesid` 属性）；Tier 0 纯文本 ≤200 字、Tier 1 ≤2000 字、Tier 2 通过 `updateMessageElement` 克隆 `#message_template .mes` 生成真 `.mes` 并 `replaceWith` 占位（永不降级）；MutationObserver supersede 外部插入的真 `.mes`；
  - rAF 帧预算调度器（每帧 ≤8ms、单帧最多 160 个占位）：Tier 0→1 覆盖视口 ±3 楼（`autoLoadOnScroll !== false` 时滚动中也可执行）；Tier 0/1→2 仅在滚动停止 ≥120ms、非触摸惯性滚动且不处于生成/同步/编辑/打字/IME/抽屉/发送/swipe 时执行（`shouldPauseTier2`）；空闲预热按 `smartTruncationCount` 约束可视区附近 Tier 2 节点总数，逐楼向上补齐相邻占位；
  - `MORE_MESSAGES_LOADED` 每批（180ms 防抖）只派发一次，同时刷新滑动按钮与高度观测；`installInstantLastFloor` 在 tiered 模式下停用回填；`#show_more_messages` 隐藏并拦截点击改为触发占位铺设；
  - HUD 徽标 `#st_ns_floor_hud`（`#首可见楼 / 总楼数`，点击输入楼层号跳转，跳转前先升级为 Tier 2）；统一锚点 `__stNsAnchor`（`capture/restore/withAnchor/isTouching/isSelfAdjusting/beginManual/endManual`，手动锚定期间 `html[data-st-ns-anchor-manual]` 关闭原生 `overflow-anchor`）；`content-visibility` 仅作用于 Tier 2 真 `.mes`，tiered 占位强制 `content-visibility: visible / contain: none`；
  - 预览期（`__stNsPreviewActive`）自动卸载 tiered 状态避免两套占位叠加；设置页新增“三层渐进渲染”开关（`tieredRendering`）。
- **视频 / 背景一致性与性能（V1–V7 / P1–P8 / effectiveBg）**：
  - `effectiveBg` 启动快照（`st_ns_effective_bg_v1`）贯通模块顶层早锁、动画背景优化器与后端早启动脚本；
  - V1 `/latest-video-poster` 增加 `time/mode/posterKey` 校验（不匹配返回 `stale:true` + `reason`），`/video-poster-sync` 记录 `mode/posterKey`，`/bg-poster` 返回带 `?v=` 的 `posterUrl`；
  - V2 陪伴模式进度回写节流（`captureCompanionPoster` 1s 节流 + 事件驱动：`loadedmetadata/loadeddata/playing/seeked/timeupdate/pause/visibilitychange`）；V3 大帧 `shrinkFrameForLs` 复用同一帧缩小，不重复抓帧；V4 海报缓存 key 带文件 `size/mtime` 身份；V5 空播放列表回退 native 并同步快照；V6 `/bg-poster` 防缓存；V7 `settings.videoResumePoster` 仅写 `/api/` 短 URL 并清理旧 `data:` 值；
  - P1 复用已有模糊填充图；P2 64px 预模糊小图缓存（`is-preblurred`）；P3 预取视频 `loadedmetadata` 不再触发 fit；P5 抓帧复用 canvas + 8×8 暗帧探测跳过；P6 无视频挂载时才写 `bg1` 背景；P7 启动期/同步期/预览期/未 settle 暂停预取；P8 外部解码能力缓存。
- **后端 `/chat-range` 放宽**：slim 模式单次读取上限 48MB（raw 仍 8MB），单楼文本截断 4000 字，错误载荷带 `{byteLen, maxBytes}`（64MB 聊天顶部 0–19 楼可正常取段）。
- **真机测试暴露并修复的问题**：
  - 占位铺设慢：`stNsStripPlainText` 先截断前缀（`max(1200, maxLen*8+600)`，截断落在标签中间时丢弃未闭合尾标签）再跑正则；`pavePlaceholders` 用预构建真实楼层 id 集合替代逐楼 `querySelector`；单帧最多插入 160 个占位；
  - `CHAT_CHANGED` 同步（数据库/记忆/前端助手处理 1600+ 楼）可持续数十秒，原先 `shouldPauseTier2` 整段暂停导致 Tier 2 长时间不升级：新增 `stNsSyncGateActive()`（`__stNsChatSyncStartedAt` + 2.5s 门控窗口），窗口过后即使仍在同步也允许 Tier 2；`upgradeFloorNow` 同规则；
  - 编辑态 CSS `#chat:has(.edit_textarea, ...)` 在 1600+ 子节点下 `:has()` 失效重算代价高：改为 JS 维护 `html[data-st-ns-editing="1"]` 根标记 + `#chat > .mes:not(:has(...))`；
  - `restoreAnchorSnap` 仅在实际改写 `scrollTop` 时设置 `selfAdjustingScroll`/`ignoreSelfScrollUntil`，避免铺设期间自身调整窗口无限续期吞掉用户滚动；
  - 预览开始时 `__stNsTieredTeardown()` 卸载 tiered 状态，`pavePlaceholders` 检测到预览激活时同样 teardown；
  - `stNsPreviewRequestRange` 中 `key` 在 `try` 块内以 `const` 声明却在 `finally` 里用于 `pending.delete(key)`，每次取段都会抛 `ReferenceError: key is not defined` 且 `pending` 永不清理：改为在 `try` 外 `let key = ''`，`finally` 正常清理；真机复测 30 楼模拟预览：`/chat-range` 0–19 返回 200 后 16 个占位全部升级 Tier 1P，失败取段（404）后二次滚动可再次发起请求，`pageerror` 为 0。
- **真机验证（adb + Termux，ST 1.19.1，Android 真机 `192.168.11.69:8000`）**：
  - 30 楼测试聊天 `stns-tiered-test-1`：占位铺设 0..29 单调、Tier 0 文本 ≤200 无 `data-st-ns-cv`、HUD 显示/点击跳转、`#show_more_messages` 隐藏、滚到顶约 1.2s 内 Tier 2 升级并渲染 ```html 块、`MORE_MESSAGES_LOADED` 每批 1 次、保存 200 幂等、开关切换正常；
  - 1663 楼聊天（15.8MB）：预览期 1656 占位 + 5 尾楼 → 全量后 1661 tiered 占位 + 2 真楼；占位铺设完成（`PAVE_DONE`）；同步期间（`syncing=true`）2.5s 门控后 `pause=false`，滚到 1593 楼后 Tier 1 覆盖视口 ±3（17 楼）→ Tier 2 逐楼升级（1592、1593 生成真 `.mes`，textLen 3166）→ 空闲预热继续升级，HUD `#1592 / 1663` 与可见首楼一致，HUD 跳转 10 楼成功；同步约 13s 后结束，`ctx.saveChat()` 返回 200 且响应带新 base；保存后文件 1664 行、JSON 全部合法、`integrity` 不变（体积 +263KB 来自 ST/扩展加载期对消息字段的归一化）；
  - 64MB 658 楼大聊天（`phone-big-test2.mjs`，`big2.log`）：预览期 651 个 Tier 0 占位；滚到顶触发 `/chat-range` 0–19（slim）返回 **200**（base `48e78441f75b`、`Total-Count: 658`、`Range-Start/End: 0-19`），48MB 上限放宽后不再 413（该次预览窗口仅约 20–30s，响应到达前全量已接管，故未观察到 Tier 1P 落地，Tier 1P 由 30 楼模拟预览验证）；全量后 gap-aware 铺设完成（`PAVE_DONE` 约 135s，期间 `syncing=true` 与插件重活争用主线程）：`skelTiered 633 + real 25 = 658`、id 序列 `0..657` 严格单调、无重复无缺口；滚到顶后 `mes0`/`mes1` 升级为真 `.mes`（`m0TextLen 2772`），HUD `#0 / 658`；`ctx.saveChat()` 返回 200（耗时约 53.7s，响应 base 仍为 `48e78441f75b`），保存后文件 64,107,089 字节 / 658 行 / sha256 `48e78441f75b5ff40ddf5d79330dfcf51b0bfe94d418205920e4c195fcc26282`，与保存前逐字段深比对仅 11 条消息被 ST 归一化补充 `swipes/swipe_id/swipe_info/variables/variables_initialized/is_ejs_processed` 字段，`mes` 内容零改动、0 条 JSON 错误；保存前备份见 `data/default-user/backups/chat______0778d50e_20261216-012121.jsonl` 等。
- **端到端 Playwright 测试**：`phone-tiered-full.mjs`（30 楼）、`phone-med-test3.mjs`（1663 楼）、`phone-big-test2.mjs`（64MB）、`phone-tiered-regress.mjs`（30 楼回归）、`phone-preview-fix-test.mjs`（预览取段 + `pending` 清理）。

### 13.4 第四批：真机回归修复（2026-12-16）

- **改造后 64MB 加载反而变慢（~140s）修复**（仅前端 `index.js`）：
  - 根因：全量到达后、`CHAT_CHANGED` 监听链执行期间（数据库/记忆等扩展重活），`stNsSyncGateActive()` 原 2.5s 门控窗口放行后，占位铺设 + 空闲预热 Tier 2 + 每帧锚点 `capture/restore` 强制布局与扩展抢主线程；`yieldFrame` 只等 `requestAnimationFrame`，切后台/锁屏时整条监听链被冻结。
  - `stNsSyncGateActive()` 改为 `return Boolean(globalThis.__stNsChatSyncing)`，同步全程 Tier 2 升级与占位铺设让路（恢复 R6）；`installTieredRendering` 新增 `isLoadingCritical()`（`__stNsChatSyncing || pendingFullLoad`）、`getPrewarmBudget()`（重聊天 `avg mes > 20000` 时预算压到 ≤4）、`schedulePave()`（关键期只登记 `deferredPaveReason` 不碰 DOM）、`__stNsOnChatSyncSettled` 钩子（`stNsEmit` finally / `loadFullChatInBackground` finally / 安全重载 finally 调用，恢复铺设与 `scheduleFrame`）；`frameTick`、`hasUpgradeWork`、`runChunk`、`resyncFromChatArray`、`onChatChanged`、`__stNsTieredSchedulePave` 全部走该门控。
  - `yieldFrame` 改 rAF 与 300ms 超时赛跑（`document.hidden` 时直接 `setTimeout(done, 16)`）。
  - 真机实测（手机本地 64MB 658 楼）：切聊天 +8.1s 预览 654 占位 → +9.2s 全量 658 楼 → +19.0s 同步结束（胶囊“完整记录与数据库已就绪（共 658 楼）”）→ 立即恢复铺设（25 真楼 + 633 占位）、HUD `#657 / 658`、`__stNsChatSettled=true`；60 个 `CHAT_CHANGED` 监听器实测总耗时约 1.4s。
- **冲突弹窗被顶部裁切修复**：
  - 根因：弹窗原为 `body` 下的 `div` + `position:fixed;inset:0;align-items:center`，受 ST 核心样式 `html { -webkit-transform: translateZ(0) }`（为 fixed 后代创建包含块）及移动端 `100lvh`/IME 布局影响，`inset:0` 相对的不是可见视口，居中后弹窗被推到屏幕上方裁切。
  - 改为 top-layer `<dialog>` + `showModal()`（不受祖先 transform 影响，相对视口定位；不支持 `showModal` 时回退 div 固定层）：宽 `min(440px, 100vw - 24px)`、`max-height: calc(100dvh - 24px - safe-area-top - safe-area-bottom)`、内部 `overflow-y:auto`、`overscroll-behavior:contain`；≤600px 时底部弹出（`inset:auto 0 0 0` + `margin-bottom: calc(12px + env(safe-area-inset-bottom))`）；`::backdrop` 半透明黑遮罩；`.st-ns-conflict-box` 增加 `backdrop-filter: blur(14px)` + `inset 0 0 0 100vmax rgba(18,18,22,.55)` 不透明底衬，解决主题色半透明导致透字；`cancel` 事件（返回键/Esc）与点击遮罩关闭并复位 `stNsConflictDialogOpen`。
  - 空聊天 409 抑制：`localMsgs === 0 && diskMsgs === 0` 直接忽略，不弹三按钮框。
  - 真机验证（手机 Chrome，视口 354×640）：模拟 `stale_base` 409 后弹窗 `DIALOG` open=true，`rect top=308 bottom=628 w=330 h=321`（完整落在视口内、底部距视口 12px），标题/说明/三按钮全部可见，无裁切、无透字；点击“取消”关闭后 `stNsConflictDialogOpen=false` 且 DOM 移除。
- **部署**：手机 `~/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/index.js`，sha256 `bf26b8cda88a52b06a45d73d0011f6325fbc62af34a9b24df40f5c68d26fa5ae`（615,498B）；旧版备份 `~/st-fix-backup-8/index.js.bak`（`768391fb…`）。

### 13.5 第五批：开放问题收口 + 输入框键盘展开/收起卡顿修复（2026-12-16）

**A. 开放问题收口（详见 §11 状态块）**
- 后端 `plugins/st-native-smooth-server/chat-store.js`：写前快照 10s 节流（`DEFAULT_SNAPSHOT_MIN_INTERVAL_MS`、`lastSnapshotAtByFile`、`snapshotMinIntervalMs` 可覆盖），`tests/chat-store.test.cjs` 新增节流用例，11/11 通过。
- 后端 `plugins/st-native-smooth-server/index.js`：新增 `POST /api/plugins/st-native-smooth-server/conflict-copies/cleanup`（清理 N 天前的冲突副本，默认 7 天，返回扫描/删除/保留计数与前 100 条删除列表）。
- 前端 `index.js`：预览空闲预取尾楼上方 1 段（600ms 定时，`stNsPreviewCleanup` 清理）；预览文本图片占位 ` [图片] `；设置页文案（“滚动时按需升级占位楼层”/“空闲预热完整楼层预算”）；“清理 7 天前的冲突副本”按钮；`cocktail-plus` 启用时的安全层不兼容黄色警告。
- 前端 `style.css`：无新增选择器（仅替换 3 处 `:has()` 并修改 `content-visibility` 规则，见下）。

**B. 输入框键盘展开/收起响应慢（真机实测根因与修复）**

真机环境：手机本地 ST 1.19.1（64MB 658 楼聊天，约 24,000 DOM 节点，其中 633 个 Tier 0 占位 + 25 条真 `.mes`），Chrome 视口 354×640 CSS px（物理 1240×2241），`interactive-widget=resizes-visual` + 扩展的 GPU 输入框抬升架构。使用 CDP Tracing（`devtools.timeline` + `invalidationTracking`）与 `PerformanceObserver` 长任务探针对比修复前后。

- **问题 1：`:has()` 失效重算（已修复）**
  - 现象：对 `<html>` 写一次样式/属性（`--st-ns-ime-lift`、`data-st-ns-*`）在手机上耗时 700–1030ms；页面共 ~336 条 `:has()` 规则（`style.css` 232、inline 84、`toggle-dependent.css` 14 等）。
  - 修复：`installHasSelectorOptimizer()` 改写 CSSOM 中开销最大的 `:has()` 选择器为 JS 维护的根属性选择器（抽屉最大化/打开、角色弹窗、思考编辑态）；`--st-ns-ime-lift` 改写 `#form_sheld` 自身、`--st-ns-textarea-max-h` 改写 `#send_textarea` 自身、view 同步按 rAF 合并；扩展自有 `style.css` 中 3 条 `:has()` 改为 `html[data-st-ns-*]` 选择器。
  - 效果：强制布局下的样式写入由 700–1030ms 降到 3–7ms（`html.style.setProperty` 6ms、`textarea` 3ms、`fs.style.color` 7ms）。
- **问题 2：`content-visibility: auto` 同步连锁布局（本次新发现，已修复，是键盘卡顿主因）**
  - 现象：修复 `:has()` 后，点击输入框/键盘展开仍出现 2.3–3.4s 的单个长任务；Trace 显示一个 RunTask 内无任何 JS 执行，却是 `ScheduleStyleRecalculation → UpdateLayoutTree(1–3 元素) → InvalidateLayout → Layout(根 #sheld，dirty 3，~95–130ms)` 连续重复 **20–22 次**（合计 2.3–2.6s），随后才触发一次 ~250–500ms 的 Paint；键盘因此延迟 3s+ 才弹出，且 BaiBai-Tools 的 100ms 延时 blur 定时器被拖到 2.3s 后才执行、超出其 1500ms 直焦宽限窗口（`$Y`），于是把 `#send_textarea` blur 掉，键盘随即收起（表现为“展开慢、闪一下又收起”）。
  - 定位实验（真机，鼠标/触摸点击 `#send_textarea`，同一会话内逐个注入 CSS 覆盖测 Trace 汇总）：
    | 覆盖 | Layout 总耗时/次数 | 结论 |
    |---|---|---|
    | 基线（cv auto，24 条楼层） | 2438–3031ms / 22 | 复现连锁布局 |
    | `contain-intrinsic-size` 去掉 auto | 2055ms / 22 | 不是它 |
    | `.mes { contain:none }` | 2209ms / 22 | 不是它 |
    | `#chat/.mes { overflow-anchor:none }` | 2108–2579ms / 22 | 不是滚动锚定 |
    | `#chat { will-change:auto }` / `contain:none` | 2140ms / 22、1518ms / 20 | 不是合成层/包含 |
    | 仅前 10 条楼层保留 cv auto | 214ms / 5 | 次数随 auto 楼层数增长 |
    | **`content-visibility: hidden`**（同 24 条） | **80–88ms / 4** | **连锁布局消失** |
    | `content-visibility: visible` | 157ms / 5 | 连锁布局消失 |
  - 修复：`style.css` 中 `html[data-st-ns-chat-cv="1"] #chat > .mes[data-st-ns-cv="1"]:not(.last_mes)` 的 `content-visibility` 由 `auto` 改为 `hidden`；`index.js` 的 `mesHeightIo`（`IntersectionObserver`，`rootMargin: 1200px`）改为**双向**维护 `data-st-ns-cv`：`isIntersecting` 时移除（解锁渲染）、离开视口余量且已真实测量时加上（锁定，仅保留测得的 `contain-intrinsic-size` 高度占位），并持续更新 `contain-intrinsic-size`。可见/近视口楼层（1200px 内）始终真实渲染，不再依赖 Blink 的 `auto` 邻近度重算。
  - 真机修复后实测（同一 64MB 聊天，adb 真实点击输入框）：`focusin` 立即触发（0ms，修复前 ~700ms+），键盘 `visualViewport` 640→374 在 +1.7s 到达（修复前 3.2–3.8s），`data-st-ns-kb-open=1`、`active=send_textarea`（BaiBai 未再误 blur），长任务由 2.9s+1.0s / 2.3s+0.4s 降为 78ms、111ms、318ms 及键盘弹出帧一次 ~780ms（20k 节点页面 Paint + 200ms 后 `setKbChatPad` 给 `#chat` 加底部留白触发的一次重排/重绘）；主线程在 focusin→键盘弹出之间大部分时间空闲，剩余延迟主要来自该机 IME 弹出耗时。
- **遗留/后续可选项**：`setKbChatPad`（键盘稳态后给 `#chat` 写 `paddingBottom`）仍会触发一次 `#chat` 全量重排+重绘（~0.5s 长任务的一部分）；如需进一步压缩，可改为不改 `#chat` padding、只保留 `#form_sheld` 抬升（代价：无法把尾楼滚到输入框上方查看）。`#chat .mes_text table` 等其它 `content-visibility: auto` 规则在超大表格场景下同理需留意，当前未触发问题。
- **部署**：手机 `index.js` sha256 `b4a4894a7de79863ce978f012cd30703560abb9ef4cfe7a700b16740d878366a`（628,365B）、`style.css` sha256 `d6e9a86c3096e58bab43b24bfbbc875a41d5c41da12bc0134119d45bcbca3f97`（58,698B）；部署前版本为 `index.js e3bf3a74…` / `style.css 9d8002b9…`。

### 13.6 第六批：快速上滑加载体验修复（预览段对齐 + 上滑预取 + 占位离屏虚拟化，2026-12-16）

用户反馈：“快速拉到楼层上方……看到一段文字，停下不动时加载速度很慢，而且不是从视野中的楼层开始加载，好像是从这一段的第一层开始加载”；“往上滑好像没有预加载”。真机（手机本地 ST，MED 1663 楼聊天，354×640）复现并定位到 4 个独立原因：

- **问题 1：预览取段错位（“从这一段的第一层开始加载”）**
  - 根因：`stNsPreviewSegmentStart` 旧实现为 `floor((floor-10)/20)*20`，把 20 的整数倍楼层（如 `#500`）算进上一段 `480–499`，用户停在 `#500` 时请求回来的段里根本没有可见楼层；同时滚动回调里有 `scrollTop > 900` 直接 return 的判断，从底部（scrollTop 数万像素）上滑时永不取段，只能看到启动预取的那一段。
  - 修复：段起点改为 `floor(floor/20)*20`（`#500` → 请求 `500–519`）；删除 `scrollTop > 900` 短路，滚动时按“视口内第一个占位楼”（`stNsPreviewFirstVisibleFloor`，二分查找，rAF 合帧）取段；并发已满/同步中时 180ms 后重查（`stNsPreviewScheduleRecheck`），保证停下后视野段一定会被请求。
- **问题 2：上滑没有预加载**
  - 修复：视口所在段就绪（或已在途）后立即向上预取相邻一段（`preload: true`，并发上限 2，可见段上限 3）；预览启动时仍保留“尾楼上方 2 段”的初始预取。实测 `rangeCalls`：停在 `#500` 时先 `500–519`（可见段）再 `480–499`（预取段）。
- **问题 3：Tier 2 升级顺序（“不是从视野中的楼层开始加载”）**
  - 根因：`buildTier2Queue` 旧实现按 `[first-1 … last+1]` 升序排列，先升级视野**上方离屏**的占位，用户停住后要等离屏楼升级完才轮到眼前这一楼。
  - 修复：`getVisibleSnapshot().visible` 按文档顺序（视口最上方楼层优先）排序，`buildTier2Queue` 先视口内可见楼层、再上下紧邻预载；`anchorFloorIdOf/findFloorNodeById` 让“锚点占位本身被替换成真 `.mes`”时按楼层号找到替换节点保持其视口位置（不再用 scrollHeight 差值兜底把视口推走）。
- **问题 4：占位节点未做离屏虚拟化（停下后“加载速度很慢”的主因）**
  - 真机实测（`__stNsTieredUpgradeFloor` 直接调用）：修复前单楼升级 JS 389ms、升级后那一帧 **3619ms**；一帧里布局+绘制 1650+ 个占位（每个带 200 字文本）是全部成本，`style.css` 里 `[data-st-ns-owner="tiered"] { content-visibility: visible !important; contain: none !important }` 让所有占位始终全量参与布局/绘制。
  - 修复：复用 `.mes` 已有的 `mesHeightIo`（`IntersectionObserver`，`rootMargin: 1200px`，**双向**维护 `data-st-ns-cv`，不用 `content-visibility: auto`，避免 §13.5 问题 2 的同步连锁布局）：`scanMesForHeight` 同时观察 `#chat > .st-ns-floor-skel`（预览期 + tiered 占位），离屏占位 `content-visibility: hidden` + 实测 `contain-intrinsic-size`（扣 padding 与 border-bottom，隐藏高度与真实高度严格一致）；`flex-shrink: 0` 防止被 flex 压扁；铺占位时每个 chunk 结束就调用 `__stNsScanMesForHeight` 让新占位及时锁定；占位被填入 Tier 1 / 1P 预览文字时若处于锁定态则先解锁，离开余量后 IO 按新高度重新锁定。
  - 真机修复后实测：单楼升级 JS **119–138ms**、升级帧 **235–466ms**（3619ms → 466ms，约 8 倍）；跳转到 `#700` 后 0.3–0.7s 内连续升级 `#721/#720/#722/#719/#723`（修复前跳 `#800` 需 3.1s 才出第一楼、之后每楼 ~2.3s）；长任务全部 ≤309ms（修复前有 1747ms/1548ms 的长任务）。
- **问题 5：连续升级期间 `MORE_MESSAGES_LOADED` 每 2.5s 派发一次**
  - 每次派发触发数据库/前端助手等扩展全量重扫（真机长任务 ~1.5s）。`scheduleMoreLoaded` 的最长等待由 2500ms 放宽到 8000ms（尾随防抖 600ms 不变），整批升级结束后只派发一次。
- **部署**：手机 `index.js` sha256 `21769cace8a1ca77…`（647,061B）、`style.css` sha256 `d799811d6a650c6d…`（与本地一致）。

### 13.7 第七批：键盘预抬升缓存按界面上下文分键 + 视频卡片 ⋮ 菜单修复（2026-12-16）

**A. 键盘预抬升缓存按“关闭键盘时的 innerHeight”分上下文（用户反馈：带底边栏的 Chrome 标签下输入框被抬得过高）**

- 根因：`st_ns_last_kb_h_v1` 旧格式只存一个纯数字（键盘高度 px）。同一台手机上，Chrome 普通标签（有地址栏/底边栏，`window.innerHeight` ≈ 640）与桌面快捷方式/全屏（无底边栏，`innerHeight` ≈ 696）的 `innerHeight` 不同，键盘弹起后 `liftPx = winH - (vvH + vvTop)` 也不同（实测 266px vs 322px）。在一种界面测得的高度缓存会被另一种界面的 `triggerPreLift` 复用，导致输入框按错误高度预抬升（过高/过低），随后还要等真实 IME 测量回调再纠正。
- 修复（`index.js` `installImeGuard`）：
  - 缓存格式改为 `{ v: 2, entries: [[closedWinH, liftPx], ...] }`（最多保留最近 4 个上下文）；旧版纯数字缓存无法判断测量上下文，`readSavedKbHeight()` 直接作废，等下一次真实测量按上下文重写。
  - 新增 `lastClosedWinH`：`syncViewportMetrics` 中仅当键盘已关闭且距最近一次 `kbJustClosed` 超过 500ms 时采样 `window.innerHeight`（`kbClosedAt` 在 `kbJustClosed` 分支记录），避免键盘收起动画中途采到错误高度。
  - `triggerPreLift()` 改为 `getCachedKbHeight(lastClosedWinH || innerHeight)`（匹配容差 ±8px）；当前上下文没有缓存时**不做预抬升**（宁可等真实 IME 测量，也不跨上下文错抬）；真实测量 `saveKbHeight(liftPx, lastClosedWinH || winH)` 按上下文写入/更新（同上下文高度差 <8px 不重写）。
- 真机验证（手机 Chrome，354×640）：打开键盘实测写入 `{"h":266,"winH":640}`（lift 266px，`vvH` 374）；人为写入另一上下文的 `{"h":322,"winH":696}` 后点击输入框：预抬升阶段 `lift:"0px"`（未跨上下文复用），真实键盘弹出后 `lift:"266px"` 且缓存被纠正为当前上下文，输入框紧贴键盘上沿、不再过高。

**B. 酒馆背景抽屉「伴侣」标签下视频卡片右上角 ⋮ 菜单无法展开**

- 现象：背景抽屉切到「伴侣」标签后，点视频卡片右上角 ⋮ 无反应，菜单不展开，锁定/重命名/删除/加入文件夹均不可用（用户反馈“不能展开，无法判断功能是否能用”）。
- 根因：扩展在 `#Backgrounds` 上注册了 **capture 阶段** click 监听，点击落在视频卡片（`.bg_example` 且 `bgfile` 为 `.mp4/.webm`）时直接 `preventDefault + stopPropagation + stopImmediatePropagation`，以阻止酒馆原生把视频设为原生背景；但酒馆的 ⋮ 开关与 `.jg-button` 菜单项都委托在 `document` 上（`scripts/backgrounds.js` 1732–1788 行），事件在捕获阶段被截断后永远到不了 `document`。原豁免名单只写了 `.BGSampleDelete, .fa-trash, .bg_delete`，与实际 DOM（`.mobile-only-menu-toggle`、`.jg-menu`、`.jg-button.jg-delete` 等）不匹配，导致整张视频卡片的菜单交互全部被吞。
- 修复（`index.js` `installNativeBgCompanionTabs`）：视频卡片点击命中 `.mobile-only-menu-toggle, .jg-menu, .jg-button, .BGSampleDelete, .fa-trash, .bg_delete` 时**不拦截**，交还酒馆原生逻辑；只有点击卡片本体（缩略图/标题）时才拦截并写入 `settings.companionBgFile/companionBgUrl`。
- 真机验证（手机 Chrome，真实触摸）：点 ⋮ → 卡片加 `mobile-menu-open`，`.jg-menu` 为 `display:flex; opacity:1; visibility:visible; z-index:4`，截图可见锁/重命名/删除/文件夹四个按钮；点“重命名” → 酒馆原生弹窗“输入新的背景名称”正常弹出（`document` 收到 click，取消后无残留）；点卡片本体 → 仍只切换伴侣视频（`companionBgFile` 1000599046→1000599063，原生 `nativeBgFile` 1000418570.jpg 与 `#bg1` 不变），选中高亮正确。
- **部署**：手机 `index.js` sha256 `7abd56d5f1565faf2b6d8703682af585db467a337e9e8b182df5482b3e502d62`（650,372B），`style.css` 无改动 `d799811d6a650c6d…`（59,383B）。§13.6 的 `index.js 21769cace8a1ca77…` 已被本批取代。

### 13.8 第八批：键盘高度一次校准（按上下文独立记忆）+ 修复输入法弹出后自动收起（2026-12-16）

**A. 点输入框后输入法弹出又立刻自动收起**

- 根因：`syncViewportMetrics` 判定“键盘展开”的原条件要求 `visualBottomGap > 24`（`visualBottomGap = winH - (vvH + vvTop)`）。但 Chrome 展开键盘后会自动把 visualViewport 在布局视口内向下平移（`vvTop` 可达 `winH - vvH`，如 266），此时 `visualBottomGap` 变为 0，被误判为“键盘刚收起”进入 `kbJustClosed` 分支并执行 `textarea.blur()`，刚弹出的输入法立刻收起。
- 修复：`isKbOpenNow = currentH > 0 && (visualBottomGap > 90 || (refH > 0 && currentH < refH - KB_OPEN_THRESHOLD))`，不再依赖 `visualBottomGap > 24`；键盘收起判定仍由 `currentH` 回升到 `refH` 附近完成。

**B. 输入框高度按界面上下文一次校准（用户：“直接校准好不用二次校准”）**

- 旧机制（§13.7）缓存的是 `liftPx`，Chrome 标签上下文实测输入框底边仍比键盘顶边高约 86px（底部工具栏 56 + 输入框 `bottom:30px` 内缩）。本批改为缓存“输入框自然底边到键盘顶边的目标距离”，只校正缓存数值，不动界面分离结构（`interactive-widget=resizes-visual` + `#form_sheld` 的 `translate3d` 抬升、`lift >= 0` 约束不变）。
- 独立 key `st_ns_kb_cal_v1`：`{ v: 2, entries: [[closedWinH, target, bottomBar], ...] }`（最多 4 个上下文，按关闭键盘时 `innerHeight` ±8px 匹配）。不读写旧 key `st_ns_last_kb_h_v1`，也不影响聊天/尾楼等其它缓存。
  - 某上下文第一次打开键盘（无校准）：不预抬升；等 `currentH:vvTop` 稳定 360ms 后用 `100lvh` 探针（`height:100lvh` 强制重算一次）实测该上下文 `bottomBar = lvh - winH`（Chrome 标签 56；快捷方式 0）；`target = round(输入框自然底边 - currentH - bottomBar)`，其中自然底边取 `offsetParent top + offsetTop + offsetHeight`（排除 transform），写入校准。
  - 已校准上下文：`triggerPreLift` 预抬升 `target + 24`；稳态 `lift = max(0, round(target - vvTop))`（`vvTop` 过大时自然落回 0，不会出现负抬升/界面分离）；`lift` 仅写入 `#form_sheld` 的 `--st-ns-ime-lift`，不写 `<html>` 避免大聊天样式重算。
  - 不同 `innerHeight` 上下文各自独立校准、互不影响；同一上下文校准值稳定后不再重写（无需二次校准）。
- 真机验证（重启手机酒馆服务后分别测试，手机 354×792 CSS，dpr 3.5，Chrome 标签与 WebAPK 快捷方式共用同一 localStorage）：
  - Chrome 普通标签（`ChromeTabbedActivity`，`innerHeight=640`，校准 `[640,180,56]`）：点输入框 → 键盘保持展开（`kb=1`、`active=send_textarea`、`vvH=374.3`、`vvT=199.1~199.4`、稳态 `lift=0`），截图确认输入框完整可见、底边距键盘顶边约 20px；收起 → `vvT=0`、`lift=0`、输入框回到底部（`fBot=610.28`）；再点 → 同上，校准值不变。
  - WebAPK 快捷方式（`SameTaskWebApkActivity`，`innerHeight=752`，校准 `[752,236,0]`）：点输入框 → `vvH=486.3`、`vvT=0`、`lift=236px`、`fBot=486.28`（紧贴键盘顶边，无底边栏），键盘保持展开，截图确认输入框紧贴键盘上沿；收起再点 → 同上，校准值不变；切到 Chrome 标签测试后再切回快捷方式仍正常（上下文隔离、互不污染）。
- **部署**：手机 `index.js` sha256 `205c0349cbfb5173d1cbd30cda374e3427ec536df494cc9e156bfe5a42350d60`（655,618B），`style.css` 无改动 `d799811d6a650c6d…`（59,383B）。回退备份：`~/st-fix-backup-11/index.js.bak`（§13.7 纯 v2 版 `99d36d22…`）。

**C. 统一两种界面输入框与键盘的间隔 + 浏览器标签页页面不再随键盘平移（最终方案）**

- 现象 1（用户反馈）：快捷方式里输入框紧挨输入法（间隔 0），应与 Chrome 浏览器标签页的间隔（约 20px）一致。根因：快捷方式 `bottomBar=0` 且 `vvTop=0`，稳态 `lift = target - vvTop = 236` 把输入框底边正好抬到键盘顶边；Chrome 标签页的 20px 间隔来自 Chrome 自动平移 `vvTop(≈199) - target(180)` 的自然余量。
- 现象 2（第一次修复引入）：只在抬升公式里统一加 `KB_CAL_GAP=20` 后，Chrome 标签页的 `lift = target - vvTop + 20` 变成会随 `vvTop` 变化的移动目标：Chrome 平移 `vvTop` → 本扩展改 `lift` → Chrome 再次 scroll-into-view 平移，形成互相追逐，表现为页面随输入法上下移动、输入框多次调整位置。而 `lift = 0` 时浏览器里那 20px 间隔本质是 Chrome 平移后停下的位置，不能靠叠加常量去“追”。
- 最终修复（`index.js` `installImeGuard`）：
  - 新增常量 `KB_CAL_GAP = 20`；`triggerPreLift` 预抬升 `cal.target + KB_CAL_GAP + KB_CAL_PRELIFT_MARGIN`；稳态抬升改为常量 `liftPx = max(0, round(target + KB_CAL_GAP))`（不再依赖 `vvTop`，一次到位，不会来回调整）。校准表 `target` 语义不变（贴边抬升量），**已有校准值无需失效/重新校准**。
  - 新增 `setBodyPanComp(vvTop)`：键盘展开且 Chrome 把 `visualViewport` 向下平移（`vv.offsetTop > 0`）时，给 `body` 加反向 `transform: translate3d(0, vvTop px, 0)` 抵消平移，使整页（聊天、顶栏、弹窗、背景）视觉上保持不动，只由 `#form_sheld` 的 `--st-ns-ime-lift` 抬升输入框；`bodyPanLoop` 在键盘动画期间每帧跟随 `vv.offsetTop`（只读 `offsetTop` + 写 GPU transform，不触发重排），`onVisualViewportChange` 里同步立即更新/归零，键盘收起 `vvTop` 归零或 `scale > 1.01`（双指缩放）时立即撤销，键盘关闭/清理时恢复 `body` 无 transform。
  - `getFormNaturalBottom` 扣掉 `lastBodyPanY`（`offsetParent` 的 rect 会带上 body 的反向平移），保证校准测量不被 body transform 污染。
  - 两种界面最终都等价于“页面纹丝不动，输入框底边距键盘顶边 20px”。
- 真机验证（`index.js` sha256 `a9c93c0219e65516e78f6de92f14189ff10fceda126f26c2b95918650601de9d`，659,659B）：
  - Chrome 标签页（innerH=640，校准 `[640,180,56]`）：点输入框 → 预抬升 224（`fBotScreen=386`）→ 键盘展开稳态 `lift=200px` 恒定、`vvT≈179~180`、`body=translate3d(0,179~180px,0)`、`fBotScreen=410~411`、`topBarScreen=0`、`chatTop=29`（与键盘关闭时完全一致），采样 1.5s+ 无任何再次调整；收起后 `body` 撤销、`fBotScreen=610`、`topBar=0`、`chatTop=29`；截图确认顶栏、聊天位置不变，输入框距键盘 20px。
  - 快捷方式（innerH=752，校准 `[752,236,0]`）：`lift=256px`、`body` 抵消 `vvT=266`（本次 WebView 也发生了自动平移，同样被 body 反向平移抵消）、`fBotScreen=466.28`、`topBarScreen=0`、`chatTop=29`，间隔 **20.0px**；截图确认与 Chrome 标签页布局/间距一致。
  - 部署备份：`~/st-fix-backup-13/index.js.bak`（条件加 gap 的中间版 `ef509052…`）；`~/st-fix-backup-12/index.js.bak`（`205c0349…`）。

**D. 浏览器标签页彻底不再被输入法改变位置（VirtualKeyboard overlaysContent，最终采用）**

- 现象（用户反馈）：C 节的 body 反向平移方案在真机上仍有肉眼可见的页面跳动——screencast 抓到键盘展开中途有一帧页面整体上移（顶栏消失、聊天文字上移约 180px），约 0.3~0.5s 后才被 body 反向平移拉回；键盘收起时 `vvTop` 瞬间归零、body transform 清理略滞后也会向下闪一帧。根因：Chrome 的 visualViewport 平移在合成线程立即生效，而 JS 在主线程 rAF 里改 body transform 会因键盘展开期间主线程繁忙而滞后；另外实测只要输入框落在 Chrome 的“键盘线”以下（Chrome 把底栏 56px 重复算进键盘高度），Chrome 就会持续 scroll-into-view 平移 `vvTop`，单纯在抬升公式里做文章无法阻止。
- 最终方案：改用 **VirtualKeyboard API 的 `overlaysContent = true`**（`navigator.virtualKeyboard`，127.0.0.1 属安全上下文，Chrome 标签页与 WebAPK 快捷方式均可用）：
  - 键盘出现时 Chrome 不再缩放/平移 visualViewport（`vvH`/`vvTop` 不变、`scrollY=0`），整页完全不动；键盘顶边由 `navigator.virtualKeyboard.boundingRect`（`geometrychange` 事件）给出。
  - 抬升：`triggerPreLift` 预抬升 `target + KB_CAL_GAP`（overlays 模式无 Chrome 平移竞争，不再加 24px 余量）；稳态按真实键盘顶边 `realKbTop = vk.top + barOffset` 计算 `lift = max(0, round(输入框自然底边 - realKbTop + 20))`。`barOffset`：当键盘展开后 `innerHeight` 仍等于关闭键盘时的上下文高度（如 640，底栏可见，`vk.top = innerHeight - vk.height` 少算了 56px）时补 `cal.bottomBar`；当 Chrome 隐藏底栏使 `innerHeight` 变大（640→696，`vk.top` 已是真实键盘顶边）时补 0。两种情况真实键盘顶边都为 431，输入框底边稳定在 411（距键盘 20px）。校准表 target/bottomBar 语义不变，已有校准继续有效；未校准上下文首次仍不抬升、360ms 后按真实键盘顶边写入校准。
  - 锁定 `#sheld` 高度：overlaysContent 下键盘展开时 Chrome 可能隐藏底栏使 `innerHeight` 640→696，`100dvh` 随之变高 56px 会让聊天区变高/消息位移。`geometrychange` 与 `syncViewportMetrics` 中把 `#sheld` 行内 `height/max-height !important` 锁到 `computeSheldLockH()` = `lastClosedWinH - sheld.top`（关闭键盘时约 611px），页面布局完全不变；关闭时由 `clearVisualSheldOverrides` 清除。并保护 `lastClosedWinH` 不被键盘展开瞬间变大的 `innerHeight` 覆盖。
  - 旧 visualViewport 逻辑与 body 反向平移保留为不支持 VirtualKeyboard API 的浏览器兜底；禁用/卸载时移除 `geometrychange` 监听并恢复 `overlaysContent = false`。
- 真机验证（`index.js` sha256 `f05947c9d4710c27808f6653d79a550c0a252c39bbe726256b83b1303bfb4610`，666,209B）：
  - Chrome 标签页（innerH=640，[640,180,56]）：真实 adb 触摸与 CDP 触摸均测；`vvH/vvT` 全程不变（640 或 696 / 0）、`sheldH=611` 恒定、`topBar=0`、聊天文字位置与关闭时一致；预抬升 200 → 稳态 `lift=199px`、`fBot=411`，真实键盘顶边 431 → 间隔 20px。两种 `innerHeight` 分支均验证：底栏可见（inH=640，vkTop=375+56=431）与底栏隐藏（inH=696，vkTop=431+0）。screencast 逐帧检查：键盘展开前后顶栏与聊天首行完全不动，无闪烁/回弹。收起后 `lift=0`、`sheldH=611`、行内高度清除、`body` 无 transform。
  - WebAPK 快捷方式（innerH=752，[752,236,0]）：`overlays=true`、`vvT=0`、`inH=752` 不变、`sheldH=723` 恒定、`vkTop=487`、`lift=255px`、`fBot=467` → 间隔 19.7px；截图确认顶栏可见、聊天位置不变、输入框距键盘约 20px，与 Chrome 标签页一致。
  - 部署备份：`~/st-fix-backup-13/index.js.bak`（中间版）；本版为最终部署版。

### 13.9 第九批：资料发送回落、聊天切换卡在 60MB、刷新后视频无声（2026-12-16 晚）

**A. 「渊神 · 资料发送 已改用普通发送…接口没有允许工具功能」**

- 根因：不是扩展或预设文件问题——手机 `data/default-user/settings.json` 的 `oai_settings.function_calling` 为 `false`（当天所有备份 10:23→18:30 均为 false）。虽然预设 `我即渊神-1122-道渊5.5.5专版.json` 内 `function_calling: true`、酒馆助手 `TavernHelper.getPreset().settings.enable_function_calling` 也为 true，但 ST 启动时 `loadOpenAISettings` 以 `settings.json` 为准，预设只在手动切换/加载时才写回 `oai_settings`。于是 `ToolManager.isToolCallingSupported()` 返回 false → Wave 脚本 `canPerformToolCalls('normal')` 为 false → `fallback` → toast「已改用普通发送」。`custom_prompt_post_processing` 为 `merge_tools`（允许值），`main_api` 为 `openai`，均无问题。
- 修复：在手机接口设置勾选「工具调用」（`#openai_function_calling`），`oai_settings.function_calling=true` 并已写入 `settings.json`（`"function_calling": true` 第 42674 行）；重启手机 ST + 新开页面后验证 `fc=true, canPerformToolCalls('normal')=true, supported=true`。此为设置层问题，扩展代码无需改动；若再次出现，优先检查接口设置里「工具调用」开关是否被关闭/被其它预设切换重置（历史：2026-12-15 也出现过一次同样的 `function_calling=false`）。

**B. 切换 43MB 聊天切不过去，一直留在 60MB 聊天**

- 根因（三处叠加）：
  1. 酒馆 `openCharacterChat` 内有 `waitUntilCondition(() => !isChatSaving, 5000)`，大聊天保存/编辑期间 `isChatSaving` 长时间为 true，5 秒超时直接 reject，点击处理器未 catch → 切换被静默放弃，界面留在 60MB 聊天。
  2. 切换过程中 `/api/characters/edit`（携带 `chat` 字段，大聊天时可达数十秒）与迟到的 `/api/characters/get`（6MB 角色卡）可能把 `characters[chid].chat` 写回旧聊天文件，导致即使切过去又被改回。
  3. 旧聊天的后台全量加载（`pendingFullLoad`）残留期间，保存锁是全局的，会误锁新聊天的保存；且「首次加载该聊天」提示在请求被中断时不会收起。
- 修复（`index.js`）：
  - 新增保存/角色编辑/聊天读取的在途计数 `chatSaveInFlight / charEditInFlight / activeChatGetInFlight` 与 `waitForChatSaveIdle()`。
  - 聊天列表点击捕获阶段接管 `onChatBlockClickCapture`：当前处于保存/编辑/读取/后台全量加载时拦截原生点击，提示「当前聊天正在保存，保存完成后会自动切换…」，等保存空闲后直接调用 `ctx.openCharacterChat(fileName)`；若原生 5 秒等待仍超时则再等空闲重试一次；接管期间再次点击会记录 `switchQueuedTarget`，以最后一次点击为准继续切换。
  - `/api/characters/edit` 的 FormData 中 `chat` 字段强制改写为当前聊天；`/api/characters/get` 返回的 `chat` 若与当前不一致则校正为当前值（不落盘，只影响页面内存）。
  - 保存锁改为按聊天隔离：`isPendingFullLoadLocked = pendingFullLoad && pendingFullLoad.key === 当前聊天 key`。
  - 首次加载 `/api/chats/get` 失败/被 abort 时收起提示并通知续传状态机。
- 真机验证（Chrome 标签，重启 ST 后）：保存进行中（`sv=1`）点击 60MB 聊天 → 约 10.8s 落到「恢复」（658 楼）；随后在 60MB 同步期间点回 43MB → 约 14.6s 落到 45MB 聊天（1664 楼）；切到 0 楼小聊天约 1.5s 且提示 opacity=0 已隐藏；空闲后 `saveMetadata()` 成功（6.3s，无错误 toast、无 409）；最终停在 45MB 聊天、胶囊「完整记录与数据库已就绪（共 1664 楼）」。

**C. 刷新页面后酒馆背景视频没有声音（设置里「开启声音」是开的）**

- 根因：浏览器禁止无用户手势的带声音自动播放，`video.play()` 拒绝后代码把 `video.muted = true` 并只挂了一次性 `pointerdown/keydown`（capture+once）解锁；移动端 `pointerdown` 触发时用户激活尚未生效，在回调里取消静音仍会失败/被再次静音；且一次性监听会被任意点击（包括播放条按钮）消耗掉，之后不再重试；`visibilitychange` 回前台也没有恢复静音状态。
- 修复（`index.js` `mountVideoPlayer`）：
  - 新增持久化解锁 `installBgVideoAudioUnlock()`：监听 `pointerup/touchend/click/keydown`（capture、passive、非 once），忽略播放条/按钮/输入框上的点击，满足 `settings.enabled && settings.mp4BgSound` 时恢复 `volume = mp4BgVolume`、`muted=false`，若暂停则 `play()`，成功后置 `bgVideoAudioUnlocked=true`。
  - `visibilitychange` 回到前台：开启声音且已解锁时恢复音量并 `muted=false` 后再 `play()`。
- 真机验证：重启 ST 后新开页面 → 视频 `muted=true, paused=false, vol=0.65, rs=4`（自动播放被静音）；真实触摸点击聊天区非按钮位置一次 → `muted=false, paused=false, vol=0.65`，`currentTime` 正常前进（8.7s）；随后多次切换聊天保持有声。

**部署**：`index.js` sha256 `3849dc0b06b6a1ae248f33c06ae70786ece7d8dea637a781ce26fbff940de8d8`（679,938B），`style.css` 未改 `1b07cf8e8824d35fdde5828022d6c9be32a74ebde5a462e75bcdfde430bf8f3e`（60,150B）；手机备份 `~/st-fix-backup-17/index.js.bak`（上一版 `577d08fb…`）。

### 13.10 第十批：删除消息后视频停播 / 上滑楼层空白 / 刷新后消息仍在删不掉（2026-12-16 晚）

- 现象（用户反馈）：点击删除消息后，背景视频不播放；界面往上滑楼层一片空白；刷新网页后消息还在、删不掉。
- 根因（四处叠加）：
  1. **删除触发前端助手重渲染风暴**：扩展 `stNsEmit` 的截断保护在 `MESSAGE_DELETED` 期间把 `power_user.chat_truncation` 抬到 1000000，前端助手（JS-Slash-Runner）的 `NN()` 在 `MESSAGE_DELETED` 回调里据此把第 0 楼到首个真实 `.mes` 之间的全部楼层（约 653 层）重渲染为完整 `.mes`，每层再发 `CHARACTER_MESSAGE_RENDERED`；扩展 `onExtUpdate` 又对每个占位执行 `__stNsTieredUpgradeFloor`（每层 ~0.85s），主线程冻结数分钟直至渲染器崩溃，期间视频停播、删除保存未完成。
  2. **resync 先删光占位再回填**：旧 `resyncFromChatArray` 把全部占位删除后按 rAF 分块重建，删除后短时间内向上滚动看到大量空白楼层。
  3. **酒馆 `updateViewMessageIds` 按顺序重排非连续真实 `.mes` 的 `mesid`**：分层渲染下真实 `.mes` 只在尾部连续、中间是占位，删中间楼层后重排会把真实 `.mes` 的 `mesid` 编号错位。
  4. **尾楼缓存只写 IDB、localStorage 残留旧数据**：删除后 localStorage 的 `st_ns_last_tail_v1::default-user` 仍是旧楼层数/旧尾楼，刷新先按旧尾楼渲染，看起来“消息还在”；另外后台全量加载/预览态时保存被锁返回假成功，此期间的删除会丢失。
- 修复（`index.js`，sha256 `e700309851d2aa2dabb9a059714332b397e4a06575cdbed2a8d72e6dc0f2d088`，690,858B）：
  - `TRUNCATION_GUARD_EVENTS` 移除 `MESSAGE_DELETED`（仅保留 `USER_MESSAGE_RENDERED / CHARACTER_MESSAGE_RENDERED`），避免前端助手 `NN()` 批量重渲染。
  - `onExtUpdate` 增加 500ms 内 >3 次的爆发判定；爆发期间或楼层不在视口附近时不升级 Tier2，仅调用 `__stNsTieredUpgradeFloorIfNear / __stNsTieredRefreshFloor`（附近才升级/刷新占位），防止批量升级风暴。
  - 新增 `floorHash(m)` 指纹写入占位 `data-st-ns-hash` 与真实 `.mes` `data-st-ns-fp`；`applyResync`（合并 setTimeout 0 去抖）改为**原地刷新**占位文本/指纹（按 tier 重写 `refreshPlaceholderFromChat`），不再删光重建；`repairRealMesIds()` 用 `data-st-ns-fp` 对照 `chat` 修正被酒馆重排错位的真实 `.mes` `mesid` 与 `.mesIDDisplay`；移除越界/重复占位后 `pavePlaceholders` 补缺。
  - MutationObserver 监听真实 `.mes` 被移除（`mes_removed`）触发 resync；新增节点补写 `data-st-ns-fp`。
  - 新增 `stNsStoreTailCache(key, header, tailMsgs, totalCount)` 同时写内存 + localStorage（≤180KB）+ IDB；`saveCurrentChatTailDebounced`、全量加载 `saveTailIdle`、原生读取路径统一走它；`MESSAGE_DELETED` 尾缓存刷新防抖缩到 60ms。
  - 新增捕获阶段 `blockDeleteAction`：`isBlockedByChatLoading()`（后台全量加载或预览态）时拦截 `#option_delete_mes / #dialogue_del_mes_ok / .mes_edit_delete / .del_checkbox / .for_checkbox` 点击并 toast「完整聊天记录仍在后台加载中，加载完成前暂不可删除楼层」，避免假保存导致删除丢失。
- 真机验证（658 楼聊天，Chrome 标签，真实触摸解锁声音）：
  - 删除末楼（删除模式 → 确认）：`chatLen` 658→657，`domMes` 3→4，占位 655→653 原地刷新（tier0 647 + tier1 6），`hasWork` 数秒内归 false，无冻结、无 TIMEOUT；保存 `/api/chats/save` 200；磁盘文件 657 行、localStorage 尾缓存 `totalCount=657`；刷新后 `chatLen=657` 且分层渲染正常（653 占位 + 4 真实 `.mes`），被删楼层不再出现。
  - 视频：删除全程 `paused=false, muted=false`，`currentTime` 持续推进（2→35s），仅在播放列表短片自然切换时有极短 `pause/play` 过渡；无 `video-pause-call` 来自扩展或删除流程。
  - 上滑：跳到 50%/20% 位置，可视区楼层为真实 `.mes`（文本长度 6155，非空白），占位均带预览文本。
  - 删除中间楼（`.mes_edit_delete` → 确认弹窗 → 删除）：`chatLen` 657→656，真实 `.mes` 经 `repairRealMesIds` 修正为连续正确 `mesid`（652/653/654/655），无错位、无空白。
  - 说明：删除后约 4.7s 出现一次 `GENERATION_STARTED (normal, {}, dryRun=true)` 及 `baibaoku bulk-count`，来自 `ST-BaiBai-Tools` 的 `MESSAGE_DELETED` 提示词 token 刷新（`promptManager.render(true)` → `tryGenerate` 干跑），属该扩展正常行为，非扩展触发，也不暂停视频。
- 部署：手机 `index.js` 同 sha256 `e7003098…`；备份 `~/st-fix-backup-18/index.js.bak`（`3849dc0b…`）。测试后已从 `~/del-test-backup.jsonl` 恢复 658 楼聊天并删除临时 `__probe.html`。

### 13.11 第十一批：刷新后旁观流点两次停止，已接收内容未落盘（2026-12-16 夜）

- 现象（用户反馈）：发送消息流式传输一半 → 刷新页面 → 流仍在继续（后端托管）→ 点两下「停止」后，已接收的半截正文没有被保存。
- 定位（服务端 `gen-logs` 与聊天文件时间线）：任务 `job_mxq7g3d1_7c47a5e859fc`（mock 模型 `gemini-4-hydrogen-流式-不抗截断`，658 楼聊天）：22:07:35 发起托管；22:08:16 前端断连、后端接管 `epoch=1`；22:09:16 旁观端两次确认停止（`OBSERVER_STREAMING, allowSavePartial=true, forceObserver=true`）；22:09:17 中转站 abort 成功；22:09:19 后端暂存原始响应 `pending_client_finalize`（frames=88，seq=87）；22:09:30 前端 `finalizePendingRawJob` 调 `/gen-finalize-message` 成功写盘（写前快照 658 楼、写后 659 楼）；22:09:33 又出现一次 658 楼保存（备份 `chat______0778d50e_20261216-220933.jsonl` 658 行），把刚写入的 659 楼定稿整份覆盖回 658 楼。
- 根因（前端定稿竞态）：`finalizePendingRawJob` 把定稿消息临时放进内存 `chat[]` 并 `emit MESSAGE_RECEIVED` 后，立刻把 `chat[]` 还原为不含新消息的旧状态（658 楼）；随后 `/gen-finalize-message` 成功，`applyFinalizeHeaders` 把页面 CAS base 更新为**定稿后 659 楼文件的哈希**。`MESSAGE_RECEIVED` 触发的扩展防抖保存此时才落下来，携带的 `chat[]` 是还原后的 658 楼、但 base 已等于磁盘 659 楼哈希 → 保存中间件 CAS 校验通过 → 用 658 楼覆盖 659 楼，定稿丢失（服务端 raw 文件已清理，无法自动补回）。
- 修复（`stream-resume-client.js`，sha256 `c072c56198dcf7378f4e8bceaf730b6a5a240b0ac02da70d5c01fcd5b0a0d1b1`，98,735B）：定稿期间不再把 `chat[]` 还原为旧快照，`emit MESSAGE_RECEIVED` 后把 `chat[]` 的对应楼层保持为 `finalizedMes`（与即将写盘的定稿一致），使任何定稿期间/之后的防抖保存都携带完整定稿（与磁盘一致时为幂等空写，不再覆盖）；仅在定稿失败且期间未发生磁盘重载时回填旧快照；409 冲突触发重载后标记 `reloadedDuringFinalize` 禁止回填过期快照。
- 部署：手机 `stream-resume-client.js` 已更新为上述 sha256，备份 `~/st-fix-backup-19/stream-resume-client.js.bak`（`2bb5f507…`）。页面需刷新一次以加载新模块（用户当时页面 22:10:10 加载，仍为旧模块）。

### 13.12 第十二批：数据风险加固（OWNER 点停兜底 / 刚定稿尾楼防覆盖 / TTL 清理 / 保存锁明确失败，2026-12-16 夜）

- 背景：§13.11 事故复盘与风险评审列出 4 项待加固点，用户要求直接落实到手机前后端插件并核对是否属于原改造方案。
- 设计文档核对结论：`plugin-stream-resume-spec.md` v2.3 已覆盖 `epoch` 栅栏、`/gen-client-saved`、`/gen-abort`、`/gen-attach`、`pending-gen-jobs.json` 恢复与 CAS 写盘；**未覆盖**以下四项，属于实现缺口/新增发现，已补入 v2.4 §2.5：
  1. `pending-raw` 与 `pending_client_finalize` 无 TTL 清理（仅 §3.3 恢复字段，无生命周期）；
  2. OWNER 在线点停假设原生 `saveChat` 必定完成（页面崩溃/断网/保存锁失败即丢半截正文）；
  3. 加载期保存锁返回伪造 `200 {result:'ok'}` 是加载安全改造时的简化实现（§6/§13 既有行为，未在续传方案中定义失败语义）；
  4. CAS 只防“旧 base 覆盖新磁盘”，未防“base 已被后端同步为新值、内存 `chat[]` 仍是旧快照”的覆盖（§13.11 根因）。
- 服务端改动（`plugins/st-native-smooth-server/stream-resume.js`，sha256 `2a4c4d826fa769f1c5416a25c95a062a27d022418bdd1f216601dbdab17f8925`，131,696B）：
  - **TTL 清理**：新增 `PENDING_FINALIZE_TTL_MS / PENDING_RAW_ORPHAN_TTL_MS = 7 天`、`PENDING_PRUNE_INTERVAL_MS = 6h`；`pruneStalePendingFinalizeAndRaw()` 在启动恢复后执行一次并周期执行（`unref` + `shutdown` 清理），超期 `pending_client_finalize` 任务删除 `pending-raw` 文件、移出账本并写 warn 日志，超期无主 `.ndjson/.json` 一并删除；`serializeJobForDisk` / 恢复 / `transitionJobToPendingClientFinalize` 增加 `finalizedAt`。
  - **OWNER 点停兜底**：`/gen-abort` 在 `allowSavePartial=false` 且存在原始帧/正文时调用 `scheduleOwnerStopFallback(job)`（12s）；`/gen-client-saved` 对“OWNER 点停且尚未观察到落盘确认”的请求返回 `{ ok:true, deferredNativeSave:true }` 且不清定时器；`notifyExternalChatSaved` 不再清理 `pending_client_finalize` 任务；到期无落盘则 `transitionJobToPendingClientFinalize(job,'aborted')` 广播 `gen_raw_ready`。
  - **内容级幂等**：`/gen-finalize-message` 在 CAS 前增加 OWNER 中止兜底判定——`job.abortedByUser && diskChatLength === baseChatLength + 1` 且磁盘尾部 assistant 正文匹配 `finalizedMes.mes` 或 `job.content` 时返回 `alreadyPersisted: true`，防原生保存抢先落盘后重复追加。
  - **刚定稿登记**：`recordRecentFinalized(chatFilePath, jobId, userHandle)`（TTL 180s），成功定稿后登记；控制器新增 `getRecentFinalizedInfo`、`pruneStalePendingFinalizeAndRaw`，`getStats` 增加 `pendingFinalizeJobs`。
- 服务端改动（`plugins/st-native-smooth-server/index.js`，sha256 `03b067d929fd963e80078d240d42c76d5f09beb94d5f174f79319dda75c8bba7`，235,466B）：
  - `chatSaveCliffGuardMiddleware` 新增**规则 4 刚定稿尾楼防覆盖**：磁盘尾部带 `extra.st_ns_job_id === recentFinalized.jobId`，传入保存缺失该楼层且为磁盘前缀（最后一条与磁盘同位置一致）→ `409 finalized_overwrite_guard`（`appendOnly:true`、`diskBase`、`diskMsgCount`）；请求头 `X-ST-NS-Tail-Delete: 1` 时放行（合法删楼）。
- 前端改动（`st-native-smooth/index.js`，sha256 `e045e65e00309ae98ca3508ece55d66436dac19e0de410721e5d973fd0b4a7b8`，695,895B）：
  - 加载期保存锁（`pendingFullLoad / activeChatGetInFlight / 尾楼预览 / 仅尾楼缓存 / 尾楼残片`）由伪造 `200 {result:'ok'}` 改为明确 `409`：`code = save_locked_loading | save_locked_tail_preview | save_locked_tail_only | save_locked_tail_slice | save_locked_get_inflight`；仅续传状态机锁保留 `{result:'ok', deferred:'stream_fsm_lock'}`；记录 `__stNsLastSaveLockAt/Code`，节流提示“同步中未写入”，并短暂过滤酒馆 `saveChat` 的通用网络错误 toast。
  - `MESSAGE_DELETED` 监听设置 `__stNsTailDeleteUntil = Date.now() + 30000`（实测扩展监听链可能耗时数秒，8s 窗口会在 `saveChat` 前过期），保存包装器在该窗口内附加 `X-ST-NS-Tail-Delete: 1`。
  - 保存 409 处理新增 `finalized_overwrite_guard`：提示并调用 `__stNsReloadCurrentChatFromServer()` 同步最新楼层。
  - 前端 `stream-resume-client.js` 无需改动（现有 `gen_raw_ready` / `reconcileWithServer` / `finalizePendingRawJob` 已覆盖 OWNER 兜底任务）。
- 真机验证（手机 ST 重启加载新插件，页面刷新加载新扩展；主聊天 658 楼未受影响）：
  - `hardening-test.mjs` 11/11 通过：规则 4 旧快照整份保存（携带最新 base）→ `409 finalized_overwrite_guard`、磁盘不变；携带 `X-ST-NS-Tail-Delete:1` → `200`；OWNER 中止后 `/gen-client-saved` 返回 `deferredNativeSave:true`；12s 后 `/gen-status` 出现 `pendingFinalize`；`/gen-pending-raw` 取回 frames；`/gen-finalize-message` 写入尾楼带 `st_ns_job_id` 且 `pendingFinalize` 清空；内容级幂等返回 `alreadyPersisted:true`、磁盘哈希不变。
  - TTL：伪造 `finalizedAt` 8 天前的待定稿任务 + 10 天前孤儿 `pending-raw` 文件 + 新鲜孤儿文件后重启：旧任务移出 `pending-gen-jobs.json`（`[]`），两个旧文件被删、新鲜文件保留，`/gen-logs` 记录“已清理 2 个过期/无主暂存原始响应文件”。
  - 加载期保存锁（CDP 注入尾楼预览标记实测）：返回 `409`，`code=save_locked_tail_preview` / `save_locked_loading`（页面全量同步中），`__stNsLastSaveLockCode` 同步记录。
  - 说明：手机 Chrome 存在两个酒馆标签（5944 WebAPK / 5945 新开），均刷新加载新扩展；后台标签 5944 在后台节流下全量同步较慢属浏览器行为，前台标签 5945 `chatLen=658`、无锁残留。
- 部署：手机 `~/SillyTavern/plugins/st-native-smooth-server/stream-resume.js`、`index.js` 与 `~/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/index.js` 哈希与 PC 一致；备份 `~/st-fix-backup-20/`（`stream-resume.js.bak` `c8024bb4…`、`server-index.js.bak` `275a0466…`、`ext-index.js.bak` `e7003098…`、`stream-resume-client.js.bak` `c072c561…`）。测试后已清理临时 `pending-raw/job_*` 与 `pending-gen-jobs.json`（`[]`）并重启酒馆确认 `running=0, pendingFinalize=0`。

### 13.13 第十三批：CDN 缓存统计竖排 / 编辑尾楼被键盘遮挡且拉不上去 / 点击编辑跳到上面楼层（2026-12-16 深夜）

- 现象（用户反馈）：
  1. 设置面板里「已缓存 330 个文件 (4.37 MB) · 本次命中 4 次」变成逐字竖排；
  2. 编辑尾楼消息时，编辑框被软键盘遮挡，且聊天区拉不上去；
  3. 点击编辑会跳转到很上面的楼层。
- 根因：
  1. **缓存统计竖排**：`#st_ns_cdn_stats` 与「清空 CDN 缓存」按钮同处 `.st-ns-row`（`display:flex; flex-wrap:nowrap`），主题的 `.menu_button` 宽度占满整行；文本 span 作为可收缩 flex 子项被压到 min-content（中文逐字可断行，仅剩约 29px 宽、189px 高）。修复：该行加 `st-ns-cdn-row`（`flex-wrap: wrap`），`#st_ns_cdn_stats` 设 `flex:1 1 100%; word-break: keep-all; overflow-wrap:anywhere; line-height:1.45`，统计文本独占一行，按钮换到下一行。
  2. **编辑尾楼键盘遮挡 / 拉不上去**：编辑框 `#curEditTextarea` 在 `#chat` 内部（非主输入框 `#form_sheld`），IME 守卫原有的键盘抬升/`#chat` 底部留白只服务底部主输入框；编辑时键盘（`overlaysContent` 或 `resizes-visual`）只覆盖 `#chat` 下半部分，`#chat` 无额外底部可滚动留白，且 `#chat` 高度锁死、页面不随键盘平移，导致尾楼编辑框被键盘遮住且滚不到键盘上方。
     - 修复（`index.js` `installImeGuard`）：新增 `getActiveEditTextarea / computeKbTopLayout / applyEditKeyboardAvoidance / revealEditAboveKb / clearEditKeyboardOverrides`：
       - 键盘展开且焦点在 `#chat` 内 `.edit_textarea` / `.reasoning_edit_textarea` 时，按真实键盘顶边（`overlaysContent` 用 `vk.boundingRect.top + barOffset`；`resizes-visual` 用 `visualViewport` 高度 + `vvTop + bottomBar`）计算安全底边；
       - 给 `#chat` 底部补足“聊天区底边到安全底边 + 28px”的 padding 留白（复用 `setKbChatPad`），让尾楼也能滚到键盘上方；
       - 给编辑框设置内联 `max-height`（`min(可视高度 - 48, 可视高度 * 0.78)`，至少 110px），让编辑框整框落在键盘上方；
       - 以最小幅度 `scrollTop` 把编辑框滚进安全区；编辑框输入（`input` 捕获监听）与键盘候选栏/高度变化（`geometrychange` / viewport 同步）时重新校正；
       - 键盘收起、焦点离开编辑框或退出编辑时移除内联 `max-height` 并恢复 `#chat` padding；`#form_sheld` 仍由 `stNsOtherFocus / stNsEditing` 隐藏。
  3. **点击编辑跳楼**：旧 `installEditScrollGuard` 在点击 `.mes_edit` 时给被编辑楼层设 `minHeight = 原高度`，180ms 后改成 `max(chatEl.clientHeight, 320)` 并调用 `scrollToEditTarget(mes, true)` 强制把编辑框顶到 `#chat` 顶部，再用 `keepEditAnchored` 每帧追 1.5s；对超高楼层（如 14,000px 尾楼）或从楼层中下部触发编辑时，内容塌缩 + 强制对齐会把视图甩到楼层顶部/很上面。
     - 修复（`index.js` `installEditScrollGuard`）：移除 `minHeight` 守卫、强制对齐和 1.5s 逐帧追踪；点击 `.mes_edit / .mes_reasoning_edit` 时仅记录被编辑楼层头部相对 `#chat` 的位置，编辑框插入后的首帧做一次最小幅度 `scrollTop` 锚点修正（防内容替换/上方重排导致楼层位移），之后只在 60/180/400ms 做“最小幅度露出编辑框”的校正（编辑框已在视口内不滚）；用户触摸滑动/滚轮立即取消校正，不抢滚动。
- 验证：
  - 本机无头 Chrome 加载手机酒馆真实主题与新 `style.css`（354×752）：`#st_ns_cdn_stats` 宽 323px、高 17px（单行横排），父行 `flex-wrap: wrap` 高 55px，按钮在下一行宽 323px；确认新 CSS 规则 `.st-ns-cdn-row` 已生效。
  - 本机无头 Chrome 加载手机酒馆真实扩展 + 注入模拟 `navigator.virtualKeyboard`（`overlaysContent=true`，`geometrychange`）对合成聊天 DOM 验证：
    - 尾楼 5200px 滚到底部点击编辑 → 内容塌缩为 620px 后视图仍停留在尾楼（尾楼 top 116px、编辑框 176~740px），无跳楼；
    - 模拟键盘顶边 452px 展开 → `data-st-ns-kb-open=1`、`#form_sheld` 隐藏、`#chat` 内联 `padding-bottom: 461px`、编辑框 `max-height: 316px` 且底边 442px（在键盘顶边上方 10px）；
    - 键盘收起 → `#chat` padding 与编辑框 `max-height` 均清空、`data-st-ns-kb-open` 移除。
  - 真机实测（手机 Chrome 页面刷新加载新代码后）：用户在尾楼实际打开编辑并弹出系统键盘时，编辑框完整显示在键盘上方、顶部编辑按钮行可见，高度按新逻辑收紧（小于原生 75dvh），随后正常完成编辑（4/4），视图停留在尾楼未跳楼。
- 部署：手机 `~/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/index.js` sha256 `3c72493da6ec03ac0cb827771f6bbad53cd1ca97a982a82aebf07aa93435de8e`（702,307B）、`style.css` sha256 `6463047dd20743867df8084b7a3ff63c3393a94de95f1fd5a32b0d759fac099a`（60,448B），与 PC 一致；备份 `~/st-fix-backup-21/`（`ext-index.js.bak` `e045e65e…`、`style.css.bak` `1b07cf8e…`）。


### 13.14 第十四批：尾楼秒开定位钉 + 20 楼向上预加载（2026-12-17 凌晨）

- 现象（用户反馈）：
  1. 尾楼秒开不是默认停在尾楼位置，有时候停在 1 楼或 10 楼占位符附近；切换聊天记录和刷新页面都可能触发；
  2. 缺少向上预加载：希望“在尾楼就预加载上面 20 楼，滑到上面 10 楼再预加载上面 20 楼”。
- 根因：
  1. 用户关闭了酒馆“生成时自动滚动到底部”（`power_user.auto_scroll_chat_to_bottom=false`，手机与本地实测均如此），酒馆 `scrollChatToBottom()` 直接 `return`，`printMessages()` 渲染完不会滚动。
  2. 尾楼秒开命中缓存后，酒馆只拿到 5 条尾楼残片并渲染最后 2 楼（`chat_truncation=2`），不会滚到底；随后后台全量到达时 `tailChanged`（缓存总数/尾楼指纹与服务器不一致，如缓存由预热写入、删改尾楼后）走 `chatEl.innerHTML='' + printMessages()` 重绘，`scrollTop` 归 0；接着 `pavePlaceholders` / 预览取段 / Tier 2 升级调用 `__stNsAnchor.capture()` 得到 `atBottom=false`，锚点补偿“忠实”保留顶部视口，用户就停在 #0/#1..#10 占位附近。
  3. 之前只有服务端内联脚本的启动钉 `installBootBottomPin`（仅刷新且命中 DOM 快照时安装、20s 过期、点击右侧/滚轮/触摸即释放）与 `installInstantLastFloor` 的 2s 临时贴底（仅 CHAT_CHANGED 触发）；切换聊天没有启动钉，慢速全量加载时钉已过期或未安装。
  4. 预览占位按 `cached.tail.length`(5) 计算 `tailLen`，但酒馆 `chat_truncation=2` 只渲染 2 楼，导致 3 楼既无占位也无真 `.mes`（楼层断档）；且酒馆渲染尾楼残片时按 0..4 编号，预览观察者按临时编号删占位会误删中段 #3/#4 占位。
  5. 预览滚动/取段请求在 `__stNsChatSyncing` 期间被直接跳过，秒开后同步链未结束时上滑取段被静默丢弃；预取只取“尾楼段 + 上方 1 段”，Tier 1 预读仅 6 楼、Tier 2 预载仅 2 楼。
- 修复（`public/scripts/extensions/third-party/st-native-smooth/index.js`）：
  1. **尾楼定位钉 Tail Pin**（`stNsTailPin*`）：秒开预览开始 / 全量到达 / 重绘 / 首次加载时启动，rAF 每帧检查并贴回底部；覆盖预览 → 全量重绘 → 占位铺设 → Tier 升级全过程，不依赖酒馆自动滚动设置；用户真正上滑（`touchmove/wheel/右侧滚动条 pointerdown/↑ PageUp Home`）、进入编辑/键盘/其他焦点/发送/滑动/生成，或流程结束稳定 1.2s 后自动释放（上限 180s）。`restoreAnchorSnap` 在钉激活期间直接以底部为目标，不再把顶部视口当锚点保留。
  2. **预览尾楼数量修正**：`stNsPreviewStart` 的 `tailLen` 改用酒馆实际渲染数 `min(cached.tail.length, chat_truncation)`；预览观察者发现酒馆按临时编号渲染的尾楼 `.mes` 时，先按 `total - tailLen + idx` 校正真实 `mesid`（含 `.mesIDDisplay`），再删除同号占位，避免误删中段占位。
  3. **移除同步门控阻断**：预览滚动、`stNsPreviewEnsureAround`、`stNsPreviewRequestRange`、`stNsPreviewScheduleRecheck` 不再因 `__stNsChatSyncing` 直接放弃；秒开启动即预取“尾楼所在 20 楼段 + 上方 20 楼一段”，并发位被占时 400ms 重试（最多 25 次）。
  4. **20 楼向上预加载**（tiered 模式）：`ST_NS_PRELOAD_AHEAD_FLOORS=20`；Tier 1（2000 字文字层）预读窗口固定为视野上方 20 楼（`snap.first-20 .. snap.first-1`，修正旧实现按“新增数”累加导致空闲帧无限向上扫的问题），随可见楼层移动；Tier 2（完整 `.mes`）空闲时按预算向上逐楼预载（普通聊天窗口内最多 25 楼真实消息，64MB 级重聊天 `getPrewarmBudget` 收紧到 4 楼）。
- 本地验证（PC 本地 ST `http://127.0.0.1:8000`，354×752 手机视口 headless Chrome，600 楼合成聊天，`auto_scroll_chat_to_bottom=false`，`chat_truncation=2`，其它第三方扩展临时禁用）：
  - 刷新路径：SSR 早预览直接停在尾楼 #598/#599；进入预览后 598 个占位 + 2 个真尾楼（`mesid=598/599`，无中段占位误删），`scrollTop` 贴底 `distBottom=0`；全量到达重绘（`scrollTop` 短暂归 0 后由 Tail Pin 立即贴回），占位分批铺设全程 `distBottom=0`；最终停在 #599，上方 20 楼（#579..#599）全部为真 `.mes`，`distBottom=0`，定位钉 `settled` 释放。
  - 切换聊天路径：`openCharacterChat` 切到另一 600 楼聊天，落点 #599、`distBottom=0`，数秒内上方 20 楼全部预载为真 `.mes`。
  - 向上滑动：每次上滑后可见楼层上方 20 楼窗口保持 Tier 1 文字预读（如可见 #587 时 Tier 1 覆盖 #567..#574 + 真实 #575..#599），继续上滑窗口随可见楼层移动，Tier 2 预载在预算内继续向上补齐。
  - 预览期上滑：触发 `wheel` 后 Tail Pin 释放（`user_wheel`），上滑 700px 可见楼层由 #590 上移到 #582，新段 `/chat-range` 请求发出（200）。
- 部署：仅改前端 `index.js`（sha256 `b7200221822bb53cdf893fcf6d7b597d37752db8f7eb62a47bd69f67961e4552`，713,439B，md5 `d6209029fa546be3f742823ac7c092f9`）；`style.css` 未变（sha256 `6463047dd20743867df8084b7a3ff63c3393a94de95f1fd5a32b0d759fac099a`）。手机备份 `~/st-fix-backup-22/index.js.bak`（702,307B），已部署到手机 `~/SillyTavern/public/scripts/extensions/third-party/st-native-smooth/index.js` 且与 PC md5 一致、手机 ST HTTP 返回 md5 一致。刷新手机酒馆页面后生效。
- 待真机确认：手机刷新/切换聊天是否直接停在尾楼；上滑时网络面板出现 20 楼一段的 `/chat-range` 请求；64MB 大聊天重绘后是否仍贴底（重聊天 Tier 2 预载预算为 4 楼）。


### 13.15 第十五批：删楼后立即刷新丢失修复 + 保存 409 自愈（2026-12-17）

- 现象：删楼后立刻刷新页面，被删楼层“复活”；本地保存偶发 409。
- 根因（3 个）：
  1. 酒馆 `deleteMessage` 只调 `saveChatDebounced()`（1000ms 防抖），刷新/关闭前 flush 未触发定时器 → 1s 内刷新删除被取消（酒馆原生行为）。
  2. 启动竞态：酒馆在扩展激活前就原生加载完当前聊天（`/api/chats/get` 未经过包装器）→ 扩展 base 映射为空 → 后续保存带 `X-ST-NS-Client:2` 却缺 `X-ST-NS-Chat-Base`。
  3. 其它插件（cocktail-plus SW）把 `/api/chats/save` 代理到 `/fast/chats-save` 并返回 200 但不带 `X-ST-NS-Chat-Base` → 本地 base 过期 → 下次保存 409 `stale_base`。
- 修复（`index.js`，sha256 `8a89cf99…`，735,565B）：
  - `MESSAGE_DELETED` 立即保存（`flushDeleteSaveNow` 串行队列，等待 `chatSaveIdle`，携带 `X-ST-NS-Tail-Delete: 1`）；`beforeunload` 在 `__stNsDeleteSavePending` 时拦截、`pagehide` 兜底保存。
  - 删楼未落盘日志 localStorage `stns_del_journal_v1`（TTL 10min，记录 postLen/lastPostFp/deletedIdx/deletedFp/prevFp，只判内容不判 swipe_id）；下次加载完成后若磁盘仍是删前状态则补删落盘。
  - base 修复：`stNsStoreTailCache` 存 baseHash；首载分支捕获 `X-ST-NS-Chat-Base`；包装器安装后 `seedCurrentChatGuardState` 从尾楼缓存或 `/chat-tail` 补齐 base 与 loadedLen；保存 409 处理新增 `finalized_overwrite_guard` 提示并调用 `__stNsReloadCurrentChatFromServer()` 同步最新楼层。
- 验证：60 楼合成聊天，删尾楼立即落盘 61→60 行、重开 59 楼；删楼 +30ms 刷新触发 beforeunload 弹窗，重开后日志补删落盘；`hardening-test.mjs` 11/11 通过。

### 13.16 第十六批：工具调用中断/重开无正文修复（2026-12-17）

- 现象（用户反馈）：
  1. 正常发送无问题、刷新页面也无问题；但不刷新页面时，生成中途关闭后台再打开后台，前端变成“正在等待首字”，中转站回复完后不能接收保存、没有正文。
  2. 生成中途关闭后台并关闭网页，再重开后台与网页，尾楼缓存加载与接收保存时机冲突，同样没有正文。
  3. 工具调用（第一轮工具调用结束 → 第二轮请求）在以上两种场景下同样断流。
- 根因：
  1. 服务端重启后 `recoverPendingJobsOnBoot` 恢复待定稿任务时，只按磁盘已有的 `rawFrames` 续写；但输出通道伪工具（`actual_content`）重写器 `outputChannelRewriter` 与 `outputChannelToolNames` 没有持久化/重建，重启后 `rawFrames` 不完整（`seq` 不从 0 开始或缺少重写器）导致续流/定稿解析不出正文，甚至整段丢失。
  2. 前端 OWNER 流式请求在“后端重启”后 SSE 连接被服务端断开（没有 `[DONE]`），`wrappedStream` 只进入 `RECOVERING` 等事件，没有主动用 `/gen-pending-raw` 拉取服务端已落盘的帧续喂给酒馆的 `StreamingProcessor`，于是酒馆一直停在“等待首字”；重启后的 job 事件也因页面不刷新收不到。
  3. 多轮工具调用时，上一轮干净结束（`sawCleanStreamEnd`）后下一轮请求在 `OWNER_STREAMING` 状态发起，被当作主聊天 job 的判断条件过严/过松导致上一轮 job 未正确 `markOwnJobEnded` + `/gen-client-saved`，重开页面后与旧 job 抢定稿。
  4. 重开页面时，`finalizePendingRawJob` 提交定稿遇 409（`stale_base` / `conflict_chat_modified`，因为尾楼缓存先把旧内容载入并保存过）后触发的 `triggerSafeReload` 与随后 `client_finalized_sync` 的 `triggerSafeReload` 并发，后者在 `fsm.reloading` 为真时被直接丢弃，导致最终页面加载的是定稿前的旧聊天（无正文）。
- 修复：
  - 服务端 `plugins/st-native-smooth-server/stream-resume.js`（sha256 `b20cdbb0…`，133,408B）：
    - `serializeJobForDisk` 持久化 `outputChannelToolNames`；`recoverPendingJobsOnBoot` 重建 `outputChannelToolNames` 集合，若存在输出通道工具或 `rawFrames` 为空/首帧 `seq !== 0` 则清空原始帧存储（含磁盘文件）从头按新帧重放；`/gen-proxy` 建 job 时 `flushPendingJobsToDisk()` 立即落盘；非延迟定稿完成时清理 `pending-raw` 文件。
  - 前端 `stream-resume-client.js`（sha256 `37483a7c…`，114,821B）：
    - 新增 `fsm.ownerStreamResuming` / `fsm.suppressLifecycleUntil` 与 `resumeOwnerStreamIntoController()`：OWNER 流在收到 `done` 却没有 `[DONE]` 或 fetch 异常时，转入 `RECOVERING` 并每 360ms 轮询 `/gen-pending-raw?jobId=`，把 `seq > lastDeliveredSeq` 的帧按 SSE 重新 `enqueue` 进原 `ReadableStream` controller（续喂酒馆原生流式解析），job 结束补发 `data: [DONE]` 并关闭流；连续 miss 时查 `/gen-status` 判断 job 是否已不在运行，必要时 `stopGeneration()` 并进入对账。
    - 多轮工具调用：新主聊天请求前若上一轮为“干净结束的 OWNER 流”，先 `markOwnJobEnded(prevJobId)` + `POST /gen-client-saved`，避免旧 job 被误认作本轮。
    - `ownerStreamResuming` 期间屏蔽 `gen_raw_ready` / `chat_persisted` / `gen_started` attach / `reconcileWithServer` 的 RECOVERING 分支，防止与续流互相打断；`GENERATION_STOPPED/ENDED` 在 `suppressLifecycleUntil` 内忽略。
    - `triggerSafeReload` 增加排队（`queuedSafeReload`）：`fsm.reloading` 期间的新请求合并排队，当前重载结束后按 `chatEpoch` 校验再执行；`finalizePendingRawJob` 收到 409 后串行等待重载空闲、以 `__stNsReloadCurrentChatFromServer` 重载，再重新提交定稿，成功后同步重载并补发 `CHARACTER_MESSAGE_RENDERED` / `GENERATION_ENDED`。
    - `parseRawResponseToDraft` 增加兜底：正文为空时解包裸 `actual_content` 工具调用参数里的 `content` / `actual_content`。
- 本地验证（统一改用本机 8080 mock：`D:\aistudio-api-oneclick-save`，`mock.enabled=true`、`default_scenario=tool-call`，`/v2` 恒返回约 60s 的 `actual_content` 伪工具流，插件展开为正文；模型名随意）：
  - `restart-tool-open`（第一轮中途杀后端、页面不刷新、重启后端）：通过 —— 续流帧 23→53，最终 `IDLE`，磁盘 6 行，MEM #5 正文完整（1685 字），无空楼/重复楼，`gen-client-saved` 已确认。
  - `reopen-tool`（杀后端 + 关网页，重启后重开）：通过 —— page2 打开即带 6 楼，`gen-finalize` 409→200，最终 `IDLE`，磁盘 7 行，MEM #5 完整。
  - `reopen-live`（只关网页、后端继续）：通过 —— page2 打开即 `OBSERVER_STREAMING` 带 job id，最终 `IDLE`，MEM 6 楼含 #5 job=…，磁盘 7 行。
  - `reopen-text`：通过 —— page2 以 `OBSERVER_STREAMING` 附着，最终 `IDLE`，MEM #5 完整，磁盘 7 行。
  - 说明：8080 mock 的 `/v2` 恒返回 `actual_content` 伪工具（插件展开成正文，`inv` 恒为 false），无法覆盖真实 function-tool 第二轮递归；`/v1` 走真实上游且非 mock，按要求未用于本轮验证。
  - 测试脚本修复：`tool-8080-test.mjs` 的 `waitStUp` 改用 `http.get`（Node `fetch` 跟随 ST 302 重定向会死循环）；`reset-st.mjs` 同步修复。

### 13.17 第十七批：编辑按钮偶发跳到高层楼修复（2026-12-17 下午）

- 现象（用户反馈）：点编辑按钮偶尔跳到很上面的楼层，编辑框留在下面。
- 根因：点编辑时酒馆 `messageEdit` 把楼层正文换成 `field-sizing: content` 的编辑框，内容瞬间撑高 `#chat`（`#chat` 是 `display:flex; flex-direction:column` 的滚动容器）。默认 `flex-shrink:1` 下纵向 flex 会挤压可收缩子项：被 `content-visibility: hidden` 锁定的离屏 `.mes`（size containment 让自动最小高度退化为 0）被压到只剩 padding（实测 20px），`overflow:hidden` 的占位节点被压到 0px；`scrollHeight` 瞬间从 3.2 万+ 塌陷到约 6 千，浏览器把 `scrollTop` 从 3.2 万夹到 7 千/1.8 万，视口落到 40 多楼，随后布局恢复但 `scrollTop` 留在小值 → 表现为“跳到很高楼层”。（用 ResizeObserver + `getComputedStyle` 在塌陷瞬间抓到 `content-visibility:hidden`、`flex-shrink:1`、高度 20px 的记录；此前已有 `flex-shrink:0` 规则但未生效/被覆盖，塌陷时计算值仍为 1。）
- 修复（`public/scripts/extensions/third-party/st-native-smooth/style.css`，sha256 `21404644…`，61,323B）：新增规则给所有楼层与占位固定 `flex-shrink: 0 !important`：
  `html[data-st-ns-chat-cv="1"] #chat > .mes, html[data-st-ns-tiered="1"] #chat > .st-ns-floor-skel, html[data-st-ns-chat-cv="1"] #chat > .st-ns-floor-skel { flex-shrink: 0 !important; }`
  编辑框撑高时溢出只产生滚动，不再挤压楼层/占位，`scrollHeight` 不再塌陷。
- 本地验证（headless Chrome 354×752，60/160 楼合成聊天 `Assistant - stns-edit-test`）：
  - 160 楼压力脚本 `debug-edit6.mjs`（点尾楼编辑，120ms 采样 + ResizeObserver 记录瞬时高度）：修复前 3/3 必现跳楼（`scrollTop` 3.3 万→7 千/1.8 万，RO 抓到锁定楼层瞬时 20px）；修复后连续 3 次均无跳楼、无塌陷。
  - `edit-jump-test.mjs all 60` 9 个场景全部 PASS：中段头部在顶/在底/在 180px、尾楼/倒数第二/倒数第四头部在顶、首楼/3 楼、双击正文+点编辑；`delta` 均在一屏内（最大 664px 为把编辑框滚入视口的必要滚动），顶部楼层漂移 ≤1 楼。
  - 测试脚本修复：`edit-jump-test.mjs` 补上 `nFloors` 变量笔误、判定标准改为“编辑框可见 + 顶部楼层漂移 ≤2 + scrollTop 变化 ≤ 一屏+编辑框高度”、双击场景改为“双击正文 + 点编辑按钮”（ST 核心无双击正文编辑，`messageEdit` 非全局函数）。
- 设置恢复：本地 ST `data/default-user/settings.json` 的 `custom_url / custom_model / v2RelayDomains` 已从测试用 8080 mock 恢复为原值（`https://yunzl.qzz.io/v1` / `pg-gemini-4-argon-low` / `yunzl.qzz.io`），其它测试未触及的字段保持现状。

### 13.18 第十八批：断网期间中转站已完成却取不回（2026-12-18 凌晨）

- 现象（用户反馈）：手机 Termux 后端存活、网页未刷新，生成中切飞行模式断网；断网期间中转站已生成完成、会话处于“待取回”；恢复网络后前端没有任何新消息（刷新网页、重启 Termux 也取不回）；当时用的是假流式模型，不确定真流式/工具调用是否同样中招。
- 根因（服务端 `stream-resume.js` 的 `/v2` 泵，对所有流式模式通用，与假流式/真流式/工具调用无关）：
  1. 断网后泵对中转站的 `POST /v2/chat/completions` 发头前失败（`!res.headersSent`、`status=0`）或 2xx 后流中途断开：旧代码把前者当作“发头前断连”最多重试 3 次（400/800/1200ms）后降级 `/v1`，`/v1` 同样断网失败 → `finalizeJob('error')` 把任务从账本/`pending-gen-jobs.json` 删除；后者在假流式/长思考期**一帧未到**时 `lastSeq=-1` 且无正文，旧条件 `lastSeq>=0||content||reasoning` 不成立 → 计为 POST 尝试，3 次后 `sendRelayAbort` + `finalizeJob('error')`，中转站会话被中止或永久滞留“待取回”。
  2. 续传 GET 自身传输失败时只 `sleep(800)` 死循环且不写日志。
  3. 转 `pending_client_finalize` 只走 400ms 防抖落盘，刚转定稿即被杀进程会丢任务。
  4. `/gen-client-saved` 只把任务移出 pending 列表，未改 `status`/未清 `pending-raw`，`/gen-status` 仍把它当“待定稿”下发；后续页面打开/对账会再次定稿，造成重复楼层（本轮复测 `restart-tool-open` 时复现）。
  5. 前端 `gen_raw_ready` 与 `finalizePendingRawJob` 未排除 `OWNER_STREAMING`，续传收尾瞬间与原生保存并行触发定稿 → 同一条回复写入两次。
- 修复：
  - 服务端：`runV2RelayPump` 传输层失败全部保持任务 `running` 并退避重试（`V2_TRANSPORT_RETRY_MAX_MS=5s`，日志前 3 次 + 每 5 次）；2xx 后流中断（含零帧）直接切 `/v2/stream/resume`（`offset=-1` 从头重放）；`/v1` 兜底网络失败回 `/v2` 继续重试；`streamFromUrlToJob` 新增 `idleTimeoutMs`（`V2_UPSTREAM_IDLE_TIMEOUT_MS=35s`，中转站心跳 10s）、`upRes` 提前 close 判定、响应头后 `req.on('error')` 标记 `headersSent=true`；`transitionJobToPendingClientFinalize` 立即同步落盘；`/gen-client-saved` 确认原生保存后彻底收尾（清 `needsClientFinalize`、`status=finalStatus|completed`、删 `pending-raw`、移出待定稿并登记保留期清理）。
  - 前端：`gen_raw_ready` 与 `finalizePendingRawJob` 在 `OWNER_STREAMING`/`ownerStreamResuming` 时跳过定稿。
- 本地验证（8080 mock + 新增可控断流 TCP 代理 `netcut-proxy.mjs` 8099→8080，`netdrop-test.mjs`）：
  - `reply-keep slow-start`（断网 52s，页面不动）PASS；`reply-refresh`（恢复后立刻刷新）PASS；`reply-restart`（断网期间杀并重启 ST）PASS：均最终 `IDLE`、磁盘 7 行、505 字正文、pending 清空、中转站会话 ACK 删除。
  - `tool-keep tool-call`（真流式工具调用 `actual_content`，断网 75s）PASS：日志 `POST 流中途断开 (aborted)，切换 /v2/stream/resume 从 seq=-1 续传` → 退避重试 → 恢复后 `completed seq=53`，正文解包 1685 字。
  - `tool-fake-keep tool-call-fake-stream`（假流式工具调用，断网 80s，期间仅 1 帧 role）PASS：`从 seq=0 续传` → `completed seq=4`，正文 1685 字。
  - `reply-keep slow-2min-fake-stream`（2 分钟假流式长回复，断网 130s）PASS：`completed seq=113`，正文 7277 字。
  - 回归：`tool-8080-test.mjs reopen-live` PASS（OBSERVER 附着、7 行、完整正文）；`restart-tool-open` PASS（6 楼无重复，`gen-client-saved` 收尾 `acked:true`；修复前端重复定稿前该用例曾出现双楼）。
- 说明：真机侧仍建议用户按原场景（假流式/真流式/工具调用 + 飞行模式断网）复测确认；mock 的 `actual_content` 走服务端输出通道解包，真实 function-tool 第二轮递归需真实上游覆盖。
