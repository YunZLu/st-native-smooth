#!/usr/bin/env bash
# 发版时运行：把 server-plugin/ 拆分为 server 分支并推送，用户的酒馆启动时会自动 git pull 更新后端
set -e
cd "$(git rev-parse --show-toplevel)"
git branch -D server 2>/dev/null || true
git subtree split --prefix=server-plugin -b server
git push -f origin server
