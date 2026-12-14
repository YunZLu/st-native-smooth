#!/usr/bin/env bash
# 酒馆伴侣 (st-native-smooth) 后端助手一键安装与配置脚本 (Linux / Termux / macOS)
# 无论用户退出一键脚本后停留在哪个目录，均会自动探测 SillyTavern 根目录。

set -euo pipefail

REPO_URL="${ST_NS_SERVER_REPO:-}"
ST_DIR=""
DRY_RUN=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --repo)
            REPO_URL="${2:-}"
            shift 2
            ;;
        --st-dir)
            ST_DIR="${2:-}"
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        -h|--help)
            echo "用法: bash install-server.sh [--repo <后端Git仓库URL>] [--st-dir <SillyTavern目录>] [--dry-run]"
            exit 0
            ;;
        *)
            shift
            ;;
    esac
done

is_st_root() {
    local dir="$1"
    [ -d "$dir" ] || return 1
    [ -f "$dir/server.js" ] || return 1
    [ -f "$dir/package.json" ] || return 1
    grep -qi '"sillytavern"' "$dir/package.json" 2>/dev/null || return 1
    return 0
}

detect_st_root() {
    # 1. 若通过参数指定，优先校验
    if [ -n "$ST_DIR" ]; then
        if is_st_root "$ST_DIR"; then
            printf '%s\n' "$ST_DIR"
            return 0
        fi
        echo "❌ 指定的目录不是有效的 SillyTavern 根目录: $ST_DIR" >&2
        return 1
    fi

    # 2. 检查当前工作目录及其向上最多 3 级目录
    local cur
    cur="$(pwd)"
    for _ in 1 2 3 4; do
        if is_st_root "$cur"; then
            printf '%s\n' "$cur"
            return 0
        fi
        local parent
        parent="$(dirname "$cur")"
        [ "$parent" = "$cur" ] && break
        cur="$parent"
    done

    # 3. 检查脚本自身所在目录向上层级（若脚本在前端扩展目录内）
    local script_dir=""
    if [ -n "${BASH_SOURCE[0]:-}" ]; then
        script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
    fi
    if [ -n "$script_dir" ]; then
        cur="$script_dir"
        for _ in 1 2 3 4 5 6; do
            if is_st_root "$cur"; then
                printf '%s\n' "$cur"
                return 0
            fi
            local p
            p="$(dirname "$cur")"
            [ "$p" = "$cur" ] && break
            cur="$p"
        done
    fi

    # 4. 扫描常见默认安装路径（适配 Termux / Linux / macOS 一键脚本）
    local candidates=(
        "$HOME/SillyTavern"
        "$HOME/sillytavern"
        "$HOME/st"
        "$HOME/SillyTavern-Launcher/SillyTavern"
        "$HOME/Desktop/SillyTavern"
        "$HOME/Documents/SillyTavern"
        "/root/SillyTavern"
    )
    local c
    for c in "${candidates[@]}"; do
        if is_st_root "$c"; then
            printf '%s\n' "$c"
            return 0
        fi
    done

    # 5. 在 $HOME 下最多搜索 3 层深度（防止改名目录漏检）
    if [ -d "$HOME" ]; then
        local found
        while IFS= read -r found; do
            local d
            d="$(dirname "$found")"
            if is_st_root "$d"; then
                printf '%s\n' "$d"
                return 0
            fi
        done < <(find "$HOME" -maxdepth 3 -name "server.js" 2>/dev/null || true)
    fi

    return 1
}

echo "🔍 正在自动定位 SillyTavern 根目录..."
if ! ST_ROOT="$(detect_st_root)"; then
    if [ "$DRY_RUN" = "1" ]; then
        echo "❌ [dry-run] 未自动找到 SillyTavern 根目录"
        exit 1
    fi
    echo "⚠️ 未能自动检测到 SillyTavern 目录（可能安装在外置盘或自定义路径）。"
    printf "请粘贴你的 SillyTavern 文件夹完整路径: "
    read -r INPUT_DIR
    INPUT_DIR="${INPUT_DIR%\'}"
    INPUT_DIR="${INPUT_DIR#\'}"
    INPUT_DIR="${INPUT_DIR%\"}"
    INPUT_DIR="${INPUT_DIR#\"}"
    if ! is_st_root "$INPUT_DIR"; then
        echo "❌ 未在该路径找到 server.js 与 SillyTavern 的 package.json，已退出。"
        exit 1
    fi
    ST_ROOT="$INPUT_DIR"
fi

echo "✅ 已定位 SillyTavern 目录: $ST_ROOT"
PLUGIN_DIR="$ST_ROOT/plugins/st-native-smooth-server"

# 寻找可能随前端一起分发的 server-plugin 子目录
EMBEDDED_SERVER_DIR=""
for cand in \
    "$ST_ROOT/public/scripts/extensions/third-party/st-native-smooth/server-plugin" \
    "$ST_ROOT/data/default-user/extensions/st-native-smooth/server-plugin"
do
    if [ -f "$cand/index.js" ]; then
        EMBEDDED_SERVER_DIR="$cand"
        break
    fi
done

if [ "$DRY_RUN" = "1" ]; then
    echo "ℹ️ [dry-run] 目标后端目录: $PLUGIN_DIR"
    echo "ℹ️ [dry-run] 内置后端源码: ${EMBEDDED_SERVER_DIR:-无}"
    echo "ℹ️ [dry-run] 指定仓库 URL: ${REPO_URL:-未指定}"
    exit 0
fi

mkdir -p "$ST_ROOT/plugins"

if [ -n "$EMBEDDED_SERVER_DIR" ]; then
    echo "📦 检测到内置后端源码，正在同步到 $PLUGIN_DIR ..."
    mkdir -p "$PLUGIN_DIR"
    cp -af "$EMBEDDED_SERVER_DIR/." "$PLUGIN_DIR/"
elif [ -n "$REPO_URL" ]; then
    if [ -d "$PLUGIN_DIR/.git" ]; then
        echo "🔄 后端插件已存在，正在拉取更新..."
        git -C "$PLUGIN_DIR" pull --ff-only || true
    elif [ -d "$PLUGIN_DIR" ] && [ -f "$PLUGIN_DIR/index.js" ]; then
        echo "ℹ️ 检测到现有后端目录（非 Git 仓库），保留现有代码并更新依赖..."
    else
        echo "⬇️ 正在克隆后端助手仓库到 $PLUGIN_DIR ..."
        git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
    fi
elif [ -f "$PLUGIN_DIR/index.js" ]; then
    echo "ℹ️ 检测到本地已有后端插件源码: $PLUGIN_DIR"
else
    echo "⚠️ 当前前端未内置后端源码且未传入仓库 URL。"
    printf "请输入后端助手 Git 仓库地址 (例如 https://github.com/xxx/st-native-smooth-server.git): "
    read -r REPO_URL
    if [ -z "$REPO_URL" ]; then
        echo "❌ 未提供后端仓库地址，已取消。"
        exit 1
    fi
    git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
fi

# 绑定 Git 仓库（server 分支），让酒馆每次启动自动更新后端插件
BACKEND_GIT_URL="https://github.com/YunZLu/st-native-smooth.git"
if command -v git >/dev/null 2>&1; then
    if [ ! -d "$PLUGIN_DIR/.git" ]; then
        echo "🔗 正在绑定后端更新源 (server 分支)，以便酒馆启动时自动更新..."
        if (cd "$PLUGIN_DIR" && git init -q && (git remote add origin "$BACKEND_GIT_URL" 2>/dev/null || git remote set-url origin "$BACKEND_GIT_URL") \
            && git fetch -q --depth 1 origin server && git checkout -q -f -B server origin/server && git branch -q --set-upstream-to=origin/server server); then
            echo "✅ 已绑定更新源，之后每次启动酒馆会自动更新后端"
        else
            echo "⚠️ 绑定更新源失败（可能无法访问 GitHub），已保留本地内置后端，之后可重新运行本命令重试"
        fi
    else
        git -C "$PLUGIN_DIR" pull --ff-only -q 2>/dev/null || true
    fi
else
    echo "⚠️ 未检测到 git，无法启用后端自动更新；请安装 git 后重新运行本命令"
fi

echo "📦 正在安装后端依赖 (npm install --omit=dev)..."
(cd "$PLUGIN_DIR" && npm install --omit=dev --no-audit --no-fund)

# 自动开启 config.yaml 中的 enableServerPlugins: true
CONFIG_FILE="$ST_ROOT/config.yaml"
if [ -f "$CONFIG_FILE" ]; then
    if grep -qE '^[[:space:]]*enableServerPlugins:[[:space:]]*true' "$CONFIG_FILE"; then
        echo "✅ config.yaml 已开启 enableServerPlugins: true"
    else
        [ ! -f "$CONFIG_FILE.bak" ] && cp "$CONFIG_FILE" "$CONFIG_FILE.bak"
        if grep -qE '^[[:space:]]*#?[[:space:]]*enableServerPlugins:' "$CONFIG_FILE"; then
            sed -i.stns 's/^[[:space:]]*#\{0,1\}[[:space:]]*enableServerPlugins:.*/enableServerPlugins: true/' "$CONFIG_FILE"
            rm -f "$CONFIG_FILE.stns"
        else
            printf '\nenableServerPlugins: true\n' >> "$CONFIG_FILE"
        fi
        echo "✅ 已自动在 config.yaml 中开启 enableServerPlugins: true"
    fi
else
    echo "⚠️ 未找到 $CONFIG_FILE，请手动确认 enableServerPlugins: true 已开启。"
fi

# 开启酒馆后端插件自动更新
if [ -f "$CONFIG_FILE" ]; then
    if grep -qE '^[[:space:]]*#?[[:space:]]*enableServerPluginsAutoUpdate:' "$CONFIG_FILE"; then
        sed -i.stns 's/^[[:space:]]*#\{0,1\}[[:space:]]*enableServerPluginsAutoUpdate:.*/enableServerPluginsAutoUpdate: true/' "$CONFIG_FILE"
        rm -f "$CONFIG_FILE.stns"
    else
        printf '\nenableServerPluginsAutoUpdate: true\n' >> "$CONFIG_FILE"
    fi
    echo "✅ 已开启 enableServerPluginsAutoUpdate: true"
fi

echo ""
echo "🎉 酒馆伴侣后端助手安装配置完成！"
echo "👉 请重启 SillyTavern（重新运行你的一键启动脚本或 node server.js），然后回到网页点击「重新检测」。"
