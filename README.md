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

### 第二步：安装后端助手（只需执行一次，无需联网下载）
> 由于 SillyTavern 安全限制，浏览器端无法直接安装 Node.js 后端插件，需在终端执行一次本地安装脚本。

#### Windows 安装步骤（通用命令，兼容“为所有人安装”与“仅当前用户安装”）
1. 打开你的 `SillyTavern` 根目录文件夹（能看到 `server.js`、`Start.bat` 的那个文件夹）；
2. 在文件夹空白处 **按住 `Shift` + 鼠标右键**，选择 **「在此处打开 PowerShell 窗口」**（Windows 11 可直接右键选 **「在终端中打开」**）；
3. 粘贴下面这行通用命令并回车（会自动在 `public\scripts\extensions\third-party` 或 `data\` 下找到本地脚本运行，安装依赖并自动在 `config.yaml` 中开启 `enableServerPlugins: true`）：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = Get-ChildItem -Path 'public\scripts\extensions\third-party','data' -Filter 'install-server.ps1' -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*st-native-smooth*' } | Select-Object -First 1; if (-not $s) { throw '未找到 install-server.ps1，请确认已在 SillyTavern 根目录运行且已安装前端扩展' }; & $s.FullName"
```

#### Termux / Linux / macOS
在 `SillyTavern` 根目录（或主目录）打开终端，运行酒馆设置 **「酒馆伴侣 → 后端助手」** 里提供的一键命令即可（自动定位本地 `install-server.sh`）。

执行完成后，**重启 SillyTavern**，回到网页点击 **「重新检测后端」** 即可。

### 手动安装后端（可选）
1. 将本仓库中的 `server-plugin/` 文件夹复制到 `SillyTavern/plugins/st-native-smooth-server/`；
2. 进入该目录运行 `npm install --omit=dev`；
3. 编辑 `SillyTavern/config.yaml`，确保存在 `enableServerPlugins: true`；
4. 重启 SillyTavern。

## 后端自动更新

首次运行本地安装命令后，后端目录 `plugins/st-native-smooth-server` 会绑定到本仓库的 `server` 分支，并自动开启 `enableServerPluginsAutoUpdate: true`。此后每次启动酒馆，酒馆会自动 `git pull` 更新后端（需已安装 git）。维护者发版后运行 `scripts/publish-server-branch.sh` 同步 `server` 分支。
