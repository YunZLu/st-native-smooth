# 酒馆伴侣

SillyTavern 原生级流畅度优化、断点续传与视频背景伴侣扩展（含前端扩展与配套后端服务端插件）。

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

1. 打开酒馆设置里的 **「酒馆伴侣 → 后端助手」**，即可直接点击 **「复制 Termux / Linux 命令」** 或 **「复制 Windows 命令」**；
2. 粘贴到终端回车执行（会自动把 `server-plugin/` 同步到 `SillyTavern/plugins/st-native-smooth-server/`、安装依赖并在 `config.yaml` 中开启 `enableServerPlugins: true`）；
3. **重启 SillyTavern**，回到网页点击 **「重新检测后端」** 即可。

### 手动安装后端（可选）
1. 将本仓库中的 `server-plugin/` 文件夹复制到 `SillyTavern/plugins/st-native-smooth-server/`；
2. 进入该目录运行 `npm install --omit=dev`；
3. 编辑 `SillyTavern/config.yaml`，确保存在 `enableServerPlugins: true`；
4. 重启 SillyTavern。
