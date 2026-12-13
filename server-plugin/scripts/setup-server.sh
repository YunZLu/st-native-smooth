#!/usr/bin/env bash
# 酒馆伴侣后端助手依赖安装与 config.yaml 启用脚本
# 适用于直接 clone 后端仓库到 plugins/st-native-smooth-server 后运行

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ST_ROOT="$(cd "$PLUGIN_DIR/../.." && pwd)"

if [ ! -f "$ST_ROOT/server.js" ]; then
    echo "❌ 未在 $ST_ROOT 找到 SillyTavern 的 server.js，请确认本目录位于 <SillyTavern>/plugins/st-native-smooth-server。"
    exit 1
fi

echo "📦 正在安装后端依赖..."
(cd "$PLUGIN_DIR" && npm install --omit=dev --no-audit --no-fund)

CONFIG_FILE="$ST_ROOT/config.yaml"
if [ -f "$CONFIG_FILE" ]; then
    if ! grep -qE '^[[:space:]]*enableServerPlugins:[[:space:]]*true' "$CONFIG_FILE"; then
        [ ! -f "$CONFIG_FILE.bak" ] && cp "$CONFIG_FILE" "$CONFIG_FILE.bak"
        if grep -qE '^[[:space:]]*#?[[:space:]]*enableServerPlugins:' "$CONFIG_FILE"; then
            sed -i.stns 's/^[[:space:]]*#\{0,1\}[[:space:]]*enableServerPlugins:.*/enableServerPlugins: true/' "$CONFIG_FILE"
            rm -f "$CONFIG_FILE.stns"
        else
            printf '\nenableServerPlugins: true\n' >> "$CONFIG_FILE"
        fi
        echo "✅ 已在 $CONFIG_FILE 开启 enableServerPlugins: true"
    else
        echo "✅ $CONFIG_FILE 已开启 enableServerPlugins: true"
    fi
fi

echo "🎉 后端助手配置完成！请重启 SillyTavern。"
