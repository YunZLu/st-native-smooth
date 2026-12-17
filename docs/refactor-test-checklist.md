# st-native-smooth 聊天加载与保存安全改造 —— 逐条测试清单

> 适用版本：v0.10（2026-12-16）。文档依据 `docs/chat-loading-safety-refactor.md`（§4 方案、§7 改动清单、§11 开放问题、§13 实现进度）。
> 设置入口：酒馆「扩展」→ **酒馆伴侣（st-native-smooth）** 设置面板，分页：`启动秒开 / 聊天渲染 / 界面优化 / 视频背景 / 后端助手 / 日志诊断`。
> **安全提示**：涉及「冲突 / 保存 / 删楼」的测试请先用一份**复制出来的小聊天**（如 20~30 楼）做，不要直接在 64MB 主聊天上制造冲突；测试前可先备份 `data/<user>/chats/*.jsonl`。

---

## 0. 改动范围速览（先知道改了哪些文件）

| 层 | 文件 | 说明 |
|---|---|---|
| 后端 | `plugins/st-native-smooth-server/chat-store.js`（新增） | 内容哈希 base、行偏移索引、`/chat-range` 读段、`commitChatFile`（CAS + 幂等 + 写前快照 10s 节流 + 原子写 + 创建模式独占） |
| 后端 | `plugins/st-native-smooth-server/index.js` | `/status` build+capabilities、`/api/chats/get` 带 `X-ST-NS-Chat-Base`、保存中间件 CAS（`stale_base` 409）、`/chat-range`、`/conflict-copies/cleanup`、SSR/早脚本按 `enabled` 注入、海报时间校验等 |
| 后端 | `plugins/st-native-smooth-server/stream-resume.js` | `/gen-finalize-message` 带 `baseHash` 校验 + 走 `commitChatFile`；`recoverPendingJobsOnBoot` 走 `commitChatFile`；`chat_persisted` 载荷加 `baseHash/msgCount` |
| 后端 | `plugins/st-native-smooth-server/tests/chat-store.test.cjs`（新增） | 11 条单测（哈希、行索引、读段截断、CAS、幂等、创建独占、快照配额、快照节流、并发） |
| 前端 | `public/scripts/extensions/third-party/st-native-smooth/index.js` | 展示层预览、三层渐进渲染（Tier 0/1/2 占位 + 帧预算调度）、`/chat-range` 取段与空闲预取、全局保存 fetch 包装注入 base、409 冲突弹窗（`<dialog>` 三按钮）、冲突副本、刷新重载、`CHAT_CHANGED` 重派发、视频/背景一致性 V1–V7 与 P1–P8、设置页新增项、`:has()` 选择器优化器、IME 样式写入迁移、`content-visibility: hidden` 双向虚拟化 |
| 前端 | `public/scripts/extensions/third-party/st-native-smooth/style.css` | 占位/Tier1P/HUD 样式、3 条 `:has()` 改根标记、离屏虚拟化改 `content-visibility: hidden` |
| 前端 | `public/scripts/extensions/third-party/st-native-smooth/stream-resume-client.js` | `isKeepAlive` 加总开关门控；`X-ST-NS-Client: 2`；`chat_persisted` 同步 base；定稿 409 重载重试 |
| 文档 | `docs/chat-loading-safety-refactor.md` | 方案、改动清单、开放问题状态、变更记录 v0.1–v0.10、实现进度 §13.1–§13.5 |

---

## A. 后端数据安全层（CAS / 快照 / 创建模式 / 定稿 / 读段）

- [ ] **A1 单测全绿**
  - 测：PC 终端执行 `node plugins/st-native-smooth-server/tests/chat-store.test.cjs`
  - 预期：输出 `11/11 passed`（含“快照节流：10s 内同一文件只写一份写前快照”）。
- [ ] **A2 后端版本与能力声明**
  - 测：手机/PC 浏览器已登录 ST 后访问 `GET /api/plugins/st-native-smooth-server/status`（或看「日志诊断」页）
  - 预期：返回含 `build`、`capabilities`（cas / chatRange / creationMode / snapshot / previewRangeFetch / conflictDialog 等均为真）。
- [ ] **A3 读取聊天返回 base**
  - 测：打开任意聊天（或 DevTools Network 看 `/api/chats/get` 响应头）
  - 预期：响应头有 `X-ST-NS-Chat-Base: <64位hex>`；文件未变时重复打开 base 相同，保存后 base 变化。
- [ ] **A4 正常保存（带当前 base）**
  - 测：在聊天里发一条消息或点保存
  - 预期：`POST /api/chats/save` 返回 200；响应头回传**新的** `X-ST-NS-Chat-Base`；磁盘文件正常追加；下次保存继续成功。
- [ ] **A5 旧 base 保存被拒（核心）**
  - 测：复制一份小聊天，页面 A 打开它；用另一设备/另一标签页 B 追加保存一条；回到页面 A 再保存（或修改一条消息后保存）
  - 预期：A 的保存返回 **409**，响应体 `error/code` 为 `stale_base`（含 `diskBase/diskMsgCount/appendOnly`）；**磁盘文件内容保持 B 写入后的样子不被覆盖**；A 页面进入冲突处理（见 C 组）。
- [ ] **A6 幂等保存**
  - 测：连续两次保存完全相同内容（不产生新消息）
  - 预期：第二次 200（不报 409），磁盘未变、不产生新快照。
- [ ] **A7 并发同 base**
  - 测：单测已覆盖；手工可用两个标签页同时点保存
  - 预期：一个成功、另一个 409 `stale_base`，磁盘只落一份内容。
- [ ] **A8 写前快照 + 10s 节流**
  - 测：对测试聊天连续保存两次（间隔 <10s），再看 `data/<user>/backups/` 下对应 `chat_<hash>_YYYYMMDD-HHMMSS.jsonl`
  - 预期：保存前旧文件被复制为快照；10s 内第二次保存**不新增**快照；间隔 >10s 再保存会新增一份。
- [ ] **A9 快照配额**
  - 测：单测已覆盖（每聊天最多 20 份、总量 512MB 上限先删最旧）
  - 预期：单测 `快照配额：最多 20 份且总大小受控` 通过；手工可制造多次保存后观察 backups 数量不超 20。
- [ ] **A10 创建模式（新建副本文件）**
  - 测：单测覆盖；真机通过 C3（冲突弹窗“新建副本聊天”）触发
  - 预期：目标文件不存在时可创建（`wx` 独占）；目标已存在 → 409 `file_exists`，**绝不覆盖**已有文件；新文件有新的 `integrity` UUID，`main_chat` 指向原名。
- [ ] **A11 断崖守卫 / 尾片守卫（规则 1/2）仍生效**
  - 测：在测试聊天里制造“保存内容比磁盘少很多楼”（如异常截断）或尾部残片保存
  - 预期：仍被拦截（409/拒绝并提示），不会把聊天截短；规则 3（CAS）在其后兜底。
- [ ] **A12 定稿写入（AI 回复落盘）**
  - 测：生成一条回复并完成定稿（流式/续传/重载后再定稿）；再用过期 base 触发定稿
  - 预期：正常定稿走 `commitChatFile`（有快照、原子写、响应回传新 `baseHash`）；`baseHash` 不一致返回 409 `stale_base` 并自动重载取新 base 重试（jobId 去重，不重复写）；`chat_persisted` 广播带 `baseHash/msgCount`。
- [ ] **A13 `/chat-range` 按段取历史**
  - 测：预览期向上滚动，看 Network `/chat-range`；或单测/手工请求 `POST /api/plugins/st-native-smooth-server/chat-range`（`fileName/start/end/slim/raw`）
  - 预期：默认 `slim=1` 只回 `mes/name/is_user/send_date/swipe_id`；`raw=1` 回原始 JSONL 对象；响应头含 `X-ST-NS-Chat-Base`、`Total-Count`、`Range-Start/End`、`X-ST-NS-Preview-Only: 1`、`no-store`；超过 50 楼自动截断；越界安全；群聊路径可用；base 与当前页不一致时前端丢弃该段。
- [ ] **A14 冲突副本清理接口**
  - 测：见 C9（设置页按钮）或直接 `POST /api/plugins/st-native-smooth-server/conflict-copies/cleanup {olderThanDays:7}`
  - 预期：只删除匹配 ` - 冲突副本 #N - YYYYMMDD-HHmmss.jsonl` 且 mtime 早于 7 天前的文件；返回 `{ok, olderThanDays, scanned, deletedCount, keptCount, deleted[]}`；正常聊天文件不动。

---

## B. 前端加载 / 预览 / 三层渐进渲染

- [ ] **B1 大聊天秒开 + 后台同步**
  - 测：手机打开 64MB 聊天（或 1000+ 楼聊天）
  - 预期：几秒内出现尾楼/占位与 HUD 徽标（`#首可见楼 / 总楼数`），同时胶囊提示后台同步中（暂不可发送）；同步完成后可发送、可正常滚动；不再出现“改造前那种十几秒白屏/整页卡死”。
- [ ] **B2 占位铺设与楼层号**
  - 测：同步完成后看历史楼层
  - 预期：`#chat` 里历史楼层是轻量占位（`.st-ns-floor-skel`，无 `mesid` 属性），数量与总楼数吻合、编号单调无缺口无重复；滚动条长度从第一帧起就接近真实。
- [ ] **B3 滚动升级（Tier 0 → 文字层 → 完整楼层）**
  - 测：向上滚动经过若干历史楼层，停下 0.2s 以上
  - 预期：滚动中先显示摘要/纯文本文字层（无图片/iframe）；停止滚动后这些楼层升级为完整 `.mes`（图片、表格、iframe 正常渲染）；已升级的楼层**不会降级**回占位。
- [ ] **B4 “滚动时按需升级占位楼层”开关**
  - 测：设置 → 聊天渲染 → 关闭该开关后再滚动
  - 预期：关闭后只升级当前视口附近的楼层，滚过不留升级；重新打开恢复。
- [ ] **B5 “空闲预热完整楼层预算”档位**
  - 测：分别切 15 / 25 / 40 / 60 楼，打开同一聊天观察空闲时自动升级为完整楼层的数量
  - 预期：预算越大，空闲预热升级的完整楼层越多（内存/耗时也相应增加）；默认 25。
- [ ] **B6 预览期按段取历史 + 图片占位 + 空闲预取**
  - 测：打开大聊天后立即向上滚动到顶部（预览期）
  - 预期：触发 `/chat-range`（并发 ≤2，20 楼对齐），返回后显示纯文本文字层；图片显示为 ` [图片] `；预览稳定约 0.6s 后自动预取尾楼上方 1 段；若后端不支持则静默降级。
- [ ] **B7 同步期发送锁**
  - 测：打开大聊天，在同步未完成时尝试发送
  - 预期：发送按钮禁用/点击无效，提示“尾楼已秒开·后台同步全量中（暂不可发送）”；同步完成后自动恢复。
- [ ] **B8 刷新楼层 / 安全重载保留草稿**
  - 测：在输入框输入一段草稿，触发重载（如冲突选“刷新楼层”或手动安全重载）
  - 预期：聊天局部更新为磁盘最新，输入框草稿仍在，视角锚点基本不跳。
- [ ] **B9 外部更新占位楼层（扩展联动）**
  - 测：用数据库/酒馆助手刷新某个仍是占位的楼层（如 `refreshMessageBlock_ACU` / `refreshOneMessage`）
  - 预期：该楼层按需升级为真 `.mes`（仅目标楼，同步期门控），扩展能读到 `.mes_text`。
- [ ] **B10 删楼 / 编辑 / 滑动后的占位校正**
  - 测：删除中间一楼、编辑一楼、滑动切换
  - 预期：占位数量/编号/HUD 随之校正，无重复/缺口；`MORE_MESSAGES_LOADED` 每批只派发一次（可看日志诊断或其它扩展行为不重复触发）。
- [ ] **B11 三层渐进渲染总开关回退**
  - 测：设置 → 聊天渲染 → 关闭“三层渐进渲染”
  - 预期：回退旧的“显示更多消息”回填方式，功能可用（性能较慢属预期）；重新打开恢复正常。

---

## C. 保存冲突处理（409 `stale_base`）

> 测法建议：复制一份 20~30 楼的小聊天 `test-cas.jsonl`，打开两个标签页/或手机+PC 同时打开它。

- [ ] **C1 纯尾部追加冲突：静默重载 + 轻提示**
  - 测：页面 A 打开测试聊天；页面 B 追加 1~2 条新消息并保存；页面 A 再追加一条并保存
  - 预期：A 的保存收到 409 `appendOnly: true` → **不弹三按钮框**，toast“已合并其他设备的新消息”，页面自动重载为磁盘最新（B 的新消息可见）。
  - 注意：按当前实现这里是「提示 + 重载」，不会把 A 本地刚追加的那条自动合并写回；若你期望“A 的新消息也保留”，请记录为待改进项（文档 §4.5 原设计为“自动合并重试一次”）。
- [ ] **C2 旧楼层修改冲突：三按钮弹窗**
  - 测：页面 A 与 B 同时打开测试聊天；B 修改/删除旧楼层（或 swipe）并保存；A 也修改旧楼层后保存
  - 预期：A 弹出确认框（`<dialog>`），标题“检测到聊天记录冲突…”，三按钮：**新建副本聊天 / 刷新楼层 / 取消**；弹窗完整可见、可滚动，不裁切。
- [ ] **C3 新建副本聊天**
  - 测：在 C2 弹窗点“新建副本聊天”
  - 预期：在 `chats/` 生成 `原名 - 冲突副本 #N - YYYYMMDD-HHmmss.jsonl`（新 integrity UUID），自动切换到副本；**原聊天磁盘文件保持不变**；baseMap/尾楼缓存同步更新；之后在副本里保存正常。
- [ ] **C4 刷新楼层**
  - 测：在 C2 弹窗点“刷新楼层”
  - 预期：页面局部刷新为磁盘最新内容，不保留静默备份，仅保留输入框草稿；不再弹冲突。
- [ ] **C5 取消**
  - 测：在 C2 弹窗点“取消”（或按返回键/点遮罩）
  - 预期：弹窗关闭，留在当前页不保存，磁盘不变；再次保存会再次进入冲突处理。
- [ ] **C6 弹窗移动端表现**
  - 测：手机（≤600px 宽）触发 C2
  - 预期：底部弹出、有 safe-area 边距、背景遮罩不透字、内部可滚动；`<dialog>` top-layer 不被顶部裁切；返回键可关闭。
- [ ] **C7 关闭“保存冲突时弹出确认框”开关**
  - 测：设置 → 聊天渲染 → 关闭 `保存冲突时弹出确认框`，重复 C2
  - 预期：不弹窗，只 toast 警告“聊天记录已在其他页面或后端更新，请刷新或重进聊天同步最新内容”，页面不保存；重新打开开关恢复弹窗。
- [ ] **C8 空聊天 409 不弹窗**
  - 测：两边都是 0 楼（仅 header 归一化差异）时保存触发 409
  - 预期：静默忽略，不弹三按钮框。
- [ ] **C9 清理 7 天前冲突副本按钮**
  - 测：设置 → 聊天渲染 → 点“清理 7 天前的冲突副本”，确认
  - 预期：先弹确认；只删 7 天前的冲突副本文件；toast 显示删除/保留数量；新副本与正常聊天不受影响。
- [ ] **C10 鸡尾酒+ 兼容警告**
  - 测：启用 cocktail-plus 后打开设置 → 聊天渲染
  - 预期：出现黄色警告（提示快路径与安全层不兼容、建议关闭快路径）；关闭/卸载 cocktail-plus 后警告消失。**已知限制**：其 `/fast/chats-save` 快路径会丢弃 `X-ST-NS-Chat-Base`，该路径上 CAS 不生效；关闭快路径后 CAS 恢复。
- [ ] **C11 扩展保存链路（base 注入）**
  - 测：用数据库/记忆/故事神谕/分幕联动/酒馆助手/鱼忆等扩展触发保存（新建聊天/写回消息）
  - 预期：同源 `/api/chats/save` 自动带 `X-ST-NS-Chat-Base`；成功响应回传的新 base 会更新 baseMap；不会出现误报 409。
- [ ] **C12 冲突后扩展自愈**
  - 测：C3/C4 完成后看数据库/记忆/前端助手状态
  - 预期：会收到一次 `CHAT_CHANGED` 重新同步，状态与磁盘一致；无重复弹窗/死循环。

---

## D. 设置 / 总开关 / 缓存 / 启动

- [ ] **D1 设置页文案与新开关**
  - 测：打开设置 → 聊天渲染
  - 预期：可见“滚动时按需升级占位楼层”“空闲预热完整楼层预算（15/25/40/60 楼）”“三层渐进渲染”“保存冲突时弹出确认框”“清理 7 天前的冲突副本”按钮；说明文字与行为一致。
- [ ] **D2 总开关关闭（优化停用、安全常开）**
  - 测：设置最上方关闭总开关（enabled=false），刷新页面后再保存/改楼
  - 预期：各类优化器停用（占位/预览/视频优化等不生效）；但 CAS、写前快照、断崖/尾片守卫仍生效（旧 base 保存仍 409）；重新打开恢复。
- [ ] **D3 版本化缓存自动失效**
  - 测：升级前后打开聊天（无需手动清缓存）
  - 预期：尾楼缓存 / CSS 快照等带版本戳（`PLUGIN_BUILD`/`schema`），旧缓存被自动忽略并重建；不会读到旧格式导致异常。
- [ ] **D4 启动 SSR / 早脚本注入**
  - 测：关闭总开关后刷新页面，看页面源码/网络文档
  - 预期：SSR/早脚本不再注入优化脚本与样式快照；重新打开后恢复。
- [ ] **D5 自动恢复上次聊天 + 尾楼秒开**
  - 测：打开某聊天后刷新/重开页面
  - 预期：自动回到上次聊天并秒开尾楼（配合预览/缓存）；关闭“自动恢复上次聊天页面”后不再自动打开。

---

## E. 视频 / 背景子系统（V1–V7 一致性、P1–P8 性能）

- [ ] **E1 `effectiveBg` 启动快照**
  - 测：在视频背景与壁纸/原生背景之间切换后重启页面
  - 预期：启动首帧按上次生效背景渲染，不出现“先壁纸再跳视频”的闪烁；原生背景模式仍显示酒馆壁纸。
- [ ] **E2 海报时间校验（V1）**
  - 测：切换视频/拖动进度后观察 `/latest-video-poster`、`/video-poster-sync`
  - 预期：`time/mode/posterKey` 不匹配时返回 `stale:true` 并重取；海报 URL 带 `?v=` 防缓存。
- [ ] **E3 伴侣模式进度回写节流（V2）**
  - 测：视频播放/暂停/切后台
  - 预期：进度回写被节流（事件驱动 + 1s 节流），不频繁写盘；海报与进度取 `max(compCache.time, progressMap)` 不倒退。
- [ ] **E4 无视频时占位（V5/§开放问题14）**
  - 测：确定要播视频但尚未拿到任何静止帧时刷新
  - 预期：首屏为纯黑占位（不先显示壁纸），拿到帧后切换；原生背景模式不受影响。
- [ ] **E5 性能项（P1/P2/P3/P5/P7/P8）**
  - 测：视频背景播放时缩放窗口/旋转屏幕、生成回复、连续切视频
  - 预期：resize 有防抖且复用模糊填充图；预模糊 64px 小图命中（`is-preblurred`）；生成期间暂停预热；无重复抓帧/纹理重传闪烁；抓帧不产生额外明显卡顿。
- [ ] **E6 视频/背景总开关**
  - 测：关闭总开关后播放视频背景
  - 预期：`recordCurrentChat`/`installNativeBgCompanionTabs`/`pollAcuPet`/`prewarmCdnMemCache` 等不再运行（无后台轮询/缓存）。

---

## F. 手机输入框 / 键盘 / 性能（本次重点修复）

> 在 64MB 大聊天上测（约 24k DOM 节点）。

- [ ] **F1 键盘展开响应**
  - 测：点输入框
  - 预期：光标/聚焦立即可见（不再等 700ms+）；键盘约 1~2s 弹出（受该机 IME 本身速度影响），弹出后输入框在键盘上方、可输入；**不会闪一下又收起**。
- [ ] **F2 键盘收起响应**
  - 测：按返回键或点聊天区收起键盘
  - 预期：键盘收起后输入框回到底部，页面不卡死、不长时间冻结（若点聊天区应能正常触发收起）。
- [ ] **F3 中文组词/连续打字不抖动**
  - 测：输入法拼音组词、快速打字、多行输入
  - 预期：输入框高度稳定不“缩小-放大”循环；候选栏变化不引起整页抖动。
- [ ] **F4 `:has()` 优化器生效**
  - 测：大聊天页 DevTools Console 执行 `window.__stNsHasOptInstalled` 与 `window.__stNsRefreshHasFlags`
  - 预期：`true`；抽屉/角色弹窗/思考编辑态相关的 `:has()` 规则已改写为 `html[data-st-ns-css-*]` 选择器（可在 Console 遍历 `document.styleSheets` 检查）。
- [ ] **F5 离屏虚拟化（新实现）**
  - 测：大聊天同步完成后 Console 查 `document.querySelectorAll('#chat > .mes[data-st-ns-cv="1"]')` 与视口附近楼层
  - 预期：离屏已测量楼层带 `data-st-ns-cv="1"` 且 `getComputedStyle(el).contentVisibility === 'hidden'`；视口附近（1200px 内）楼层**没有**该属性（正常渲染）；滚动时自动解锁/重新锁定，滚回可见内容完整、无空白/高度跳变。
- [ ] **F6 离屏虚拟化开关**
  - 测：关闭“离屏消息虚拟化 (content-visibility)”后再打开大聊天
  - 预期：功能正常，只是内存/重绘开销变大；重新打开恢复虚拟化。
- [ ] **F7 编辑楼层防遮挡**
  - 测：在大聊天里编辑一条楼层（手机）
  - 预期：编辑框不被键盘/顶部栏遮挡，上方离屏消息不会把编辑框顶走。

---

## G. 兼容性回归（既有功能不能被破坏）

- [ ] **G1 流式生成/断点续传**：生成中刷新页面/切后台再回来 → 能续接或正确收尾，不重复写入。
- [ ] **G2 滑动切换（swipe）/重新生成**：视角不被钉在旧位置，尾楼正常跟随。
- [ ] **G3 群聊**：打开群聊聊天、保存、`/chat-range`、冲突处理都可用（群聊路径同样带 base）。
- [ ] **G4 小聊天（<10 楼）**：无占位/无异常 HUD，预览层不干扰正常渲染。
- [ ] **G5 日志诊断页**：FPS、长任务、消息数等指标正常显示，无持续报错。

---

## H. 快速上滑 / 加载体验（v0.7 第六批，2026-12-16）

- [ ] **H1 快速上滑停住的取段正确**：在大聊天（≥1000 楼）里从底部快速上滑到任意楼层（如 `#500`，20 的整数倍楼层也测）后停住 → Network 里 `/chat-range` 请求的 `start` 是 `500`（不是 `480`），视野内的楼层随即出现文字预览。
- [ ] **H2 上滑预取**：停住后除视野段外还会多请求“上一段”（如 `480–499`）；继续缓慢上滑到 `#499` 附近时文字已就绪、无需等待。
- [ ] **H3 停止后从视野中的楼层开始升级**：停住后首个被替换成完整消息的是视口最上方那一楼（HUD 显示的楼层），随后依次向下/紧邻，而不是先升级视野上方的离屏楼层。
- [ ] **H4 单楼升级不再卡顿**：手机上停止滚动后每楼升级（整帧）应在 ~0.5s 内（`window.__stNsTieredUpgradeFloor(f)` 返回耗时 ~100ms 级），连续升级不再出现 1.5s+ 长任务。
- [ ] **H5 占位离屏虚拟化生效**：大聊天里 `document.querySelectorAll('#chat > .st-ns-floor-skel[data-st-ns-cv="1"]').length` 接近占位总数（只有视口 ±1200px 内的占位是未锁定的）；滚动时可见楼层正常显示文字、无空白/高度跳动。
- [ ] **H6 输入框/键盘回归**：占位虚拟化后，点击输入框键盘展开仍应快速（不能被新的 content-visibility 拖慢）。
- [ ] **H7 `MORE_MESSAGES_LOADED` 派发频率**：连续升级一批楼层期间，扩展只在整批结束（或 8s 上限）时收到一次通知，不再每 2.5s 触发一次全量重扫。
- [ ] **H8 键盘预抬升按界面上下文缓存（第七批，已被第八批校准取代）**：在 Chrome 普通标签（有底边栏，`innerHeight≈640`）与桌面快捷方式/全屏（无底边栏，`innerHeight≈752`）两种界面分别点输入框 → 键盘弹出后不会自动收起，两种界面输入框底边距键盘顶边的间隔应一致（约 20px），键盘弹出后不会自动收起，**键盘升降期间页面（聊天、顶栏、聊天区高度）完全不动、不随输入法平移或闪烁**，输入框只做一次预抬升→稳态（不再多次调整位置），收起再点仍一致（overlaysContent 模式下 `innerHeight` 可能 640↔696 变化但页面布局不变）；Console 里 `localStorage.getItem('st_ns_kb_cal_v1')` 为 `{"v":2,"entries":[[关闭键盘时innerHeight, target, bottomBar],...]}`（如 `[[752,236,0],[640,180,56]]`），同一上下文不再重写（无需二次校准），旧 key `st_ns_last_kb_h_v1` 不再被读写。
- [ ] **H9 伴侣标签视频卡片 ⋮ 菜单（第七批）**：背景抽屉 →「伴侣」标签 → 点视频卡片右上角 ⋮ → 展开锁定/重命名/删除/加入文件夹菜单且各项可用（重命名会弹出酒馆原生输入框）；点卡片本体仍只切换伴侣视频，不改变酒馆原生背景。

---

## I. 聊天切换 / 后台视频声音 / 工具调用（2026-12-16 晚，§13.9）

- **I1 大聊天切换不丢失**：在 60MB 聊天里点发送/编辑触发保存，保存进行中立刻打开「聊天记录」点 43MB 聊天 → 应弹出「当前聊天正在保存，保存完成后会自动切换…」并最终落到 43MB 聊天（不会因原生 5 秒等待超时被静默丢弃）。验证：`characters[chid].chat` 与 `chat.length` 都切到目标；无 `Timed out waiting for condition to be true`。
- **I2 切换后旧加载不覆盖角色**：切换期间 `/api/characters/edit` 的 `chat` 字段应被改写为当前聊天、`/api/characters/get` 返回的 `chat` 若与当前不一致应被校正；最终 `characters[chid].chat` 不会被旧请求写回旧文件。
- **I3 保存锁按聊天隔离**：旧聊天的后台全量加载未结束时切到新聊天，新聊天保存不应被误拦截（`isPendingFullLoadLocked` 仅当 `pendingFullLoad.key === 当前聊天 key` 才生效）。
- **I4 连点切换**：接管切换进行中再次点击另一行 → 以最后一次点击为准继续切换（`switchQueuedTarget`）。
- **I5 首次加载提示不残留**：切到未缓存的小聊天/空聊天 → 「首次加载该聊天…」提示应在加载完成后隐藏（opacity 0）；请求被中断时也会收起提示。
- **I6 后台视频刷新后有声**：刷新页面后视频自动播放被浏览器静音（`muted=true, paused=false`）→ 用户在聊天区任意非按钮位置轻触一次 → `muted=false, paused=false, volume=mp4BgVolume`；点播放条按钮不会被解锁逻辑抢回；切后台再回前台（`visibilitychange`）若已解锁则保持有声。
- **I7 资料发送（Wave）不回落普通发送**：接口设置里「工具调用 / function_calling」开启且 `custom_prompt_post_processing` 为 `merge_tools`（或其它允许值）时，`ToolManager.canPerformToolCalls('normal') === true`，发送时不再出现「渊神 · 资料发送 已改用普通发送」。

## 附：常用排查命令（手机/PC 终端）

```bash
# 后端单测（PC 仓库根目录）
node plugins/st-native-smooth-server/tests/chat-store.test.cjs

# 语法检查
node --check plugins/st-native-smooth-server/index.js
node --check plugins/st-native-smooth-server/chat-store.js
node --check plugins/st-native-smooth-server/stream-resume.js
node --check public/scripts/extensions/third-party/st-native-smooth/index.js

# 浏览器 Console（打开大聊天后）
window.__stNsHasOptInstalled                     // true
JSON.stringify(SillyTavern.getContext().chatId)  // 当前聊天
```

测试时若发现异常，优先记录：聊天文件名与楼数、操作步骤、Console 报错、Network 里对应请求的状态码与响应头（`X-ST-NS-Chat-Base` / `X-ST-NS-Chat-Rev` / `X-ST-NS-Client`）。


---

## J. 尾楼秒开定位钉 / 20 楼向上预加载，2026-12-17 凌晨，§13.14

- **J1 刷新后停在尾楼**：在关闭“自动滚到底部”的设置下刷新尾楼秒开聊天 → 早预览、全量重绘、占位铺设全程视口贴底，最终停在最后一楼（`distBottom=0`），不会停在 #1/#10 占位附近。
- **J2 切换聊天停在尾楼**：从聊天 A 切换到聊天 B（含从聊天管理弹窗切换）→ 秒开后直接停在 B 的尾楼，随后上方 20 楼陆续预载为真消息。
- **J3 尾楼预加载 20 楼**：停在尾楼空闲 5~8s 后，上方连续约 20 楼为真 `.mes`（普通聊天），64MB 重聊天按预算（4 楼）向上预载；重绘后仍贴底。
- **J4 上滑预加载窗口跟随**：从尾楼向上滑动 → 可见楼层上方 20 楼保持 Tier 1 文字可读（再往上仍是 #N 占位），继续上滑窗口随可见楼层上移，不会整部聊天一次升成文字层。
- **J5 预览期上滑取段**：秒开预览尚未完成全量时上滑 → 出现 `/chat-range` 请求（当前 20 楼段 + 上方 20 楼段），Tail Pin 在用户手势后释放，预览文字层随上滑补齐。
- **J6 尾楼占位连续**：秒开预览期 #chat 内 0..total-tailLen-1 全部有占位、尾楼真 `.mes` 的 `mesid` 为真实楼层号（如 598/599），中段（#3/#4）占位不被误删。


---

## K. 工具调用中断 / 重开无正文（§13.16），2026-12-17

测试环境：本机 8080 mock（`D:\aistudio-api-oneclick-save`，`mock.enabled=true`、`default_scenario=tool-call`，`/v2` 返回约 60s 的 `actual_content` 伪工具流并被插件展开为正文）；`tool-8080-test.mjs`。

- **K1 生成中途杀后端、页面不刷新、重启后端**：`node .workbuddy-ai/pw/tool-8080-test.mjs restart-tool-open` → 最终 `IDLE`、磁盘 6 行、MEM #5 为完整正文（1685 字），无空楼/重复楼。
- **K2 生成中途杀后端 + 关网页，重启后重开网页**：`... reopen-tool` → page2 打开带 6 楼，`gen-finalize` 409→200，最终 `IDLE`、磁盘 7 行、MEM #5 完整。
- **K3 生成中途只关网页、后端继续**：`... reopen-live` → page2 打开即 `OBSERVER_STREAMING` 带 job id，最终 `IDLE`、MEM #5 完整、磁盘 7 行。
- **K4 同上（文本模式）**：`... reopen-text` → page2 以 `OBSERVER_STREAMING` 附着，最终 `IDLE`、MEM #5 完整、磁盘 7 行。
- 说明：8080 mock 的 `/v2` 恒返回 `actual_content` 伪工具（插件展开成正文，`inv=false`），真实 function-tool 第二轮递归（`restart-tool-round2` / `normal-tool`）无法由该 mock 覆盖，需真实上游或支持 function tool 的 mock。
- 注意：运行测试需给 Bash 命令足够超时（默认 120s 会把测试进程连同其拉起的 ST 一起杀掉）；`waitStUp` 已改用 `http.get`。

---

## L. 编辑按钮跳到高层楼（§13.17），2026-12-17

测试环境：本机 ST 127.0.0.1:8000，headless Chrome 354×752，合成聊天 `Assistant - stns-edit-test`。

- **L1 160 楼压力复现**：`node .workbuddy-ai/pw/debug-edit6.mjs`（点尾楼编辑，采样 2s + ResizeObserver 记录锁定楼层高度）→ `jumped= false`，全程无楼层被压到 20px、`scrollTop` 不塌陷（修复前 3/3 必现）。
- **L2 编辑跳楼回归套件**：`node .workbuddy-ai/pw/edit-jump-test.mjs all 60` → 9/9 PASS：`mid-edit-header-at-top / at-bottom / at-180`、`tail-edit-last / second-last / fourth-last`、`top-edit-first / floor3`、`mid-dblclick-edit`；判定：编辑框可见 + 顶部楼层漂移 ≤2 + `scrollTop` 变化 ≤ max(900, 1.5×视口高)。
- 真机提示：手机若仍有“编辑跳楼”复现，先确认加载的是新 `style.css`（sha256 `21404644…`，61,323B）。


---

## M. 保存被拦截期间屏蔽酒馆“聊天无法保存”报错开关（hideSaveLockedErrorToast），2026-12-17

设置位置：酒馆伴侣 → 聊天渲染 → 「插件拦截保存期间，不显示酒馆“聊天无法保存”报错提示」（默认开启，写入 `extension_settings['st-native-smooth'].hideSaveLockedErrorToast`）。

- **M1 默认开启**：尾楼缓存加载 / 后台同步 / 尾楼残片等保护窗口内，本扩展拦截 `/api/chats/save`（或群聊保存）返回 409 时，酒馆原生 toastr.error（中文标题“聊天无法保存 / 无法保存群聊”，英文“Chat could not be saved / Group chat could not be saved”）被屏蔽；本扩展自己的“酒馆伴侣 · 数据保护”黄色提示仍显示。
- **M2 关闭开关**：同上场景酒馆原生报错正常弹出，便于排查。
- **M3 不误伤**：非保存锁窗口（`__stNsSaveLockNoticeUntil` 过期）或无关报错（如 “API Error”）不受影响。
- 自动化验证：`node .workbuddy-ai/pw/test-hide-save-toast.mjs`（headless Chrome，本地 127.0.0.1:8000）→ `onZh/onEn/onGroup=0`、`outsideWindow=1`、`unrelated=1`、`offZh/offEn=1`、`restoredSetting=true`、`afterRestoreZh=0`。

---

## N. 断网期间中转站完成待取回却取不回（§13.18），2026-12-18

测试环境：本机 ST 127.0.0.1:8000 + 8080 mock 中转站 + 可控断流代理 `netcut-proxy.mjs`（监听 8099→转发 8080，控制口 8098 `/cut` 关闭监听并掐断在途 socket、`/restore` 恢复）；测试脚本 `node .workbuddy-ai/pw/netdrop-test.mjs <mode> <scenario> <cutAtMs> <downMs>`（页面 `custom_url=http://127.0.0.1:8099/v1`、`model=mock-model`、`v2RelayDomains=127.0.0.1`）。断流均发生在任务启动后 3s，断网期间中转站照常跑完并落盘“待取回”。

- **N1 普通流式·页面不动（`reply-keep slow-start 3000 52000`）**：离线期 FSM 保持 `OWNER_STREAMING`，服务端日志 `POST 流中途断开 (aborted)，切换 /v2/stream/resume 从 seq=-1 续传` + `续传连接中断 (ECONNREFUSED 127.0.0.1:8099)` 退避 400/800/1600/5000…；恢复后 `任务结束 status=completed seq=51`，磁盘 7 行、505 字正文、`IDLE`、pending 清空、中转站会话 `acked` 删除。
- **N2 普通流式·恢复后刷新（`reply-refresh slow-start 3000 52000`）**：刷新后 `LOADING → RECOVERING`，`/gen-pending-raw` 200 → `/gen-finalize-message` 409→200，磁盘含 `job=` 标记正文、`IDLE`。
- **N3 普通流式·断网期间重启后端（`reply-restart slow-start 3000 52000`）**：重启后从 `pending-gen-jobs.json` 恢复 `running` 任务并继续重试续传；恢复后 `pending-raw` 200 → 原生保存 → `/gen-client-saved 200 {"ok":true,"acked":true}`，磁盘 7 行、505 字、`IDLE`、pending 清空。
- **N4 真流式工具调用（`tool-keep tool-call 3000 75000`，`function_calling=true` + `actual_content`）**：`从 seq=-1 续传` → `completed seq=53`，服务端输出通道解包 `actual_content → 正文 1685 字`，磁盘 7 行、`IDLE`、`gen-client-saved 200`。
- **N5 假流式工具调用（`tool-fake-keep tool-call-fake-stream 3000 80000`，60s 静默期内断网、仅收到 role 帧）**：`从 seq=0 续传` → `completed seq=4`，正文 1685 字、磁盘 7 行、`IDLE`。
- **N6 假流式 2 分钟长回复（`reply-keep slow-2min-fake-stream 3000 130000`，119s 静默期内断网）**：`从 seq=0 续传` → `completed seq=113`，正文 7277 字、磁盘 7 行、`IDLE`、`acked` 删除。
- **N7 回归**：`tool-8080-test.mjs reopen-live`（`slow-start`）PASS：OBSERVER 附着、磁盘 7 行、505 字、`IDLE`；`tool-8080-test.mjs restart-tool-open`（`tool-call`）PASS：杀后端重启后 6 楼无重复、正文 1685 字、`/gen-client-saved 200 acked:true`（未修前端 `OWNER_STREAMING` 定稿守卫前此用例会出现原生保存 + 定稿双楼）。
- 备注：`tool-8080-test.mjs normal-tool` 的 `waitSettled(60s)` 短于 mock `tool-call` 总时长（约 66s），会提前结束并把任务留在待定稿，属脚本等待上限问题，不代表功能失败；测试后需 `node .workbuddy-ai/pw/reset-st.mjs` 清理测试聊天任务。
