# 酒馆伴侣

SillyTavern 实用流畅度优化、断点续传与视频背景辅助扩展（含前端扩展与配套后端服务端插件）。

## 主要特性
- **首屏与长聊天流畅度优化**：首屏 SSR 样式防闪、输入法防卡顿、长聊天窗口化离屏优化、尾楼极速预加载。
- **生成托管与断点续传**：支持中转站 `/v2` 断点续传与 `/v1` 后台连接保活，刷新页面、切卡、切后台甚至后端重启均可原位恢复并防断崖写盘。
- **视频背景与联动**：支持本地目录 / WebDAV / SMB 播放列表、预缓存与低速切换、AI 生成期自动限速让路、关闭/切后台 `ffmpeg` 可选静止帧同步。

---

## 安装指南

### 第一步：安装前端扩展（酒馆界面一键安装）
1. 打开 SillyTavern → **扩展** → **安装扩展**；
2. 粘贴本仓库地址：
   ```text
   https://github.com/YunZLu/st-native-smooth.git
   ```
3. 点击安装并刷新页面。

### 第二步：安装后端助手（只需执行一次）
> 由于 SillyTavern 安全限制，浏览器端无法直接安装 Node.js 后端插件，需在终端执行一次安装。安装脚本自带**自动寻找 SillyTavern 目录**，退出一键脚本后无论停在根目录还是项目目录均可直接运行。

#### Windows 一行命令（PowerShell 或 CMD 均可，任意目录运行）
打开 **PowerShell** 或 **CMD（命令提示符）**，粘贴下方这一行命令回车即可（会自动搜索 `C:` / `D:` / `E:` 等盘符中的 SillyTavern 目录、同步 `server-plugin/`、安装依赖并开启 `enableServerPlugins: true`）：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/YunZLu/st-native-smooth/main/scripts/install-server.ps1 | iex"
```
> 若无法访问 `raw.githubusercontent.com`，也可直接在 `SillyTavern` 根目录打开终端执行：
> ```powershell
> powershell -ExecutionPolicy Bypass -File .\public\scripts\extensions\third-party\st-native-smooth\scripts\install-server.ps1
> ```

#### Termux / Linux / macOS
打开酒馆设置里的 **「酒馆伴侣 → 后端助手」**，点击 **「一键复制 Termux / Linux / macOS 安装命令」** 粘贴到终端回车执行即可。

执行完成后，**重启 SillyTavern**，回到网页点击 **「重新检测后端」** 即可。

### 手动安装后端（可选）
1. 将本仓库中的 `server-plugin/` 文件夹复制到 `SillyTavern/plugins/st-native-smooth-server/`；
2. 进入该目录运行 `npm install --omit=dev`；
3. 编辑 `SillyTavern/config.yaml`，确保存在 `enableServerPlugins: true`；
4. 重启 SillyTavern。
