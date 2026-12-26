# 更新日志

## v1.0.1 (2026-12-26)

### 性能优化
- **消除离屏测量与尾楼贴底的同步回流死循环**：在 `mesHeightIo` 中严格分离样式读取与写入（缓存 `.st-ns-floor-skel` 与 `.mes` 的竖向边距），并将 `stNsTailPinTick()` 贴底检查节流至每 `120 ms` 一次，避免 60fps 每帧读取 `scrollHeight` 引发全量强制同步回流。
- **加载期后台请求去重与让路**：对 `/api/plugins/baibaoku/v1/tokenizers/bulk-count` 增加并发复用、15 秒短时结果缓存及关键加载期最多 2.5 秒的让路；对 `cache-status` 与 `last-active-chat` 增加并发复用与短时缓存；在聊天加载与同步窗口期内对 `/api/settings/save` 进行 1500 ms 防抖合并。
- **补齐历史楼层时不再连带重刷最新楼**：`scheduleMoreLoaded()` 不再全局广播 `MORE_MESSAGES_LOADED`，改为仅对本次新升级出来的楼层分别派发单楼渲染事件（`USER_MESSAGE_RENDERED` / `CHARACTER_MESSAGE_RENDERED`），避免触发最新楼 MVU 状态栏 `iframe` 重复重载。
- **放宽智能截断楼层下限**：将空闲预热完整楼层预算下限由 `10` 放宽至 `3`，并在设置下拉框中新增 `5 楼（极速·重型状态栏）` 与 `10 楼（轻快）` 档位，降低重型状态栏卡片的并发 `iframe` 开销。

### 问题修复
- **修复尾楼缓存加载期上滑被拉回底部的问题**：`stNsTailPinStart()` 绑定聊天标识并在同一聊天内尊重用户上滑状态（`__stNsUserBootScrolled`）；全量数据到达时（包括原地校准与重绘路径）保留并恢复非底部阅读锚点，避免闪烁与跳回末尾。
- **修复刷新页面时角色卡酒馆助手脚本漏加载**：在 `APP_READY` 与 `CHAT_CHANGED` 后新增 `healThCharacterScripts()` 轻量巡检，当检测到角色卡本身带有 `tavern_helper.scripts` 但 `TavernHelper.getScriptTrees({ type: 'character' })` 为空时，自动唤醒其内部监听器刷新角色脚本树。
- **修复数据库桌面宠物开启后仍被隐藏的问题**：修正 `pollAcuPet()` 读取方式，优先调用 `AutoCardUpdaterAPI.features.getAll()`（兼容 `get()`），确保开启桌宠后能及时清除 `data-st-ns-hide-acu-pet` 隐藏标记。
- **修复总开关未拦截自动聊天瘦身的问题**：在 `stNsSlimCanRun()`、`stNsAutoSlimAttempt()`、`scheduleStNsAutoSlim()` 及 60 秒定时巡检中补齐 `settings.enabled` 总开关判断。
