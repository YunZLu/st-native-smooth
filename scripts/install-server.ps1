# 酒馆伴侣 (st-native-smooth) 后端助手一键安装脚本 (Windows PowerShell)
param(
    [string]$Repo = "",
    [string]$StDir = "",
    [switch]$DryRun
)

if (-not $Repo) {
    if ($env:ST_NS_SERVER_REPO) {
        $Repo = $env:ST_NS_SERVER_REPO
    } else {
        $Repo = "https://github.com/YunZLu/st-native-smooth.git"
    }
}

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

function Test-StRoot {
    param([string]$Dir)
    if (-not $Dir -or -not (Test-Path -LiteralPath $Dir -PathType Container)) { return $false }
    $srv = Join-Path $Dir "server.js"
    $pkg = Join-Path $Dir "package.json"
    if (-not (Test-Path -LiteralPath $srv) -or -not (Test-Path -LiteralPath $pkg)) { return $false }
    try {
        $raw = Get-Content -LiteralPath $pkg -Raw -Encoding UTF8
        return $raw -match '"sillytavern"'
    } catch {
        return $false
    }
}

function Find-StRoot {
    if ($StDir) {
        if (Test-StRoot $StDir) { return (Resolve-Path -LiteralPath $StDir).Path }
        throw "指定的目录不是有效的 SillyTavern 根目录: $StDir"
    }

    # 1. 当前工作目录向上查找
    $cur = (Get-Location).Path
    for ($i = 0; $i -lt 4; $i++) {
        if (Test-StRoot $cur) { return $cur }
        $parent = Split-Path -Path $cur -Parent
        if (-not $parent -or $parent -eq $cur) { break }
        $cur = $parent
    }

    # 2. 脚本所在目录向上查找
    if ($PSScriptRoot) {
        $cur = $PSScriptRoot
        for ($i = 0; $i -lt 6; $i++) {
            if (Test-StRoot $cur) { return $cur }
            $parent = Split-Path -Path $cur -Parent
            if (-not $parent -or $parent -eq $cur) { break }
            $cur = $parent
        }
    }

    # 3. 常见默认路径与所有本地盘符浅层搜索
    $candidates = @(
        (Join-Path $HOME "SillyTavern"),
        (Join-Path $HOME "Desktop\SillyTavern"),
        (Join-Path $HOME "Documents\SillyTavern"),
        (Join-Path $HOME "Downloads\SillyTavern"),
        "C:\SillyTavern",
        "D:\SillyTavern",
        "E:\SillyTavern",
        "F:\SillyTavern"
    )
    foreach ($c in $candidates) {
        if (Test-StRoot $c) { return $c }
    }

    # 4. 在 $HOME 及各本地盘符浅层搜索 server.js
    $roots = @($HOME)
    foreach ($drv in (Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue)) {
        if ($drv.Root -and $drv.Root -ne "A:\" -and $drv.Root -ne "B:\") {
            $roots += $drv.Root
        }
    }
    foreach ($r in $roots) {
        $found = Get-ChildItem -Path $r -Filter "server.js" -Recurse -Depth 2 -ErrorAction SilentlyContinue
        foreach ($f in $found) {
            if (Test-StRoot $f.DirectoryName) { return $f.DirectoryName }
        }
    }

    return $null
}

Write-Host "🔍 正在自动定位 SillyTavern 根目录..."
$stRoot = Find-StRoot
if (-not $stRoot) {
    if ($DryRun) { throw "[DryRun] 未自动找到 SillyTavern 根目录" }
    Write-Host "⚠️ 未能自动检测到 SillyTavern 目录。"
    $inputDir = (Read-Host "请拖入或粘贴你的 SillyTavern 文件夹路径").Trim().Trim('"').Trim("'")
    if (-not (Test-StRoot $inputDir)) {
        throw "未在该路径找到 server.js 与 SillyTavern 的 package.json。"
    }
    $stRoot = (Resolve-Path -LiteralPath $inputDir).Path
}

Write-Host "✅ 已定位 SillyTavern 目录: $stRoot"
$pluginDir = Join-Path $stRoot "plugins\st-native-smooth-server"

$embedded = $null
foreach ($cand in @(
    (Join-Path $stRoot "public\scripts\extensions\third-party\st-native-smooth\server-plugin"),
    (Join-Path $stRoot "data\default-user\extensions\st-native-smooth\server-plugin")
)) {
    if (Test-Path -LiteralPath (Join-Path $cand "index.js")) {
        $embedded = $cand
        break
    }
}

if ($DryRun) {
    Write-Host "ℹ️ [DryRun] 目标后端目录: $pluginDir"
    exit 0
}

New-Item -ItemType Directory -Force -Path (Join-Path $stRoot "plugins") | Out-Null

if ($embedded) {
    Write-Host "📦 检测到内置后端源码，正在同步..."
    New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
    Copy-Item -Path (Join-Path $embedded "*") -Destination $pluginDir -Recurse -Force
} elseif ($Repo) {
    if (Test-Path -LiteralPath (Join-Path $pluginDir ".git")) {
        Write-Host "🔄 后端插件已存在，正在拉取更新..."
        git -C $pluginDir pull --ff-only
    } elseif (Test-Path -LiteralPath (Join-Path $pluginDir "index.js")) {
        Write-Host "ℹ️ 检测到现有后端目录，保留代码并更新依赖..."
    } else {
        Write-Host "⬇️ 正在克隆后端助手仓库..."
        git clone --depth 1 $Repo $pluginDir
    }
} elseif (Test-Path -LiteralPath (Join-Path $pluginDir "index.js")) {
    Write-Host "ℹ️ 检测到本地已有后端插件源码: $pluginDir"
} else {
    $Repo = (Read-Host "请输入后端助手 Git 仓库地址").Trim()
    if (-not $Repo) { throw "未提供后端仓库地址，已取消。" }
    git clone --depth 1 $Repo $pluginDir
}

# 绑定 Git 仓库（server 分支），让酒馆每次启动自动更新后端插件
$backendGitUrl = "https://github.com/YunZLu/st-native-smooth.git"
if (Get-Command git -ErrorAction SilentlyContinue) {
    if (-not (Test-Path -LiteralPath (Join-Path $pluginDir ".git"))) {
        Write-Host "🔗 正在绑定后端更新源 (server 分支)，以便酒馆启动时自动更新..."
        Push-Location $pluginDir
        try {
            git init -q
            git remote add origin $backendGitUrl 2>$null
            if ($LASTEXITCODE -ne 0) { git remote set-url origin $backendGitUrl }
            git fetch -q --depth 1 origin server
            if ($LASTEXITCODE -ne 0) { throw "fetch failed" }
            git checkout -q -f -B server origin/server
            git branch -q --set-upstream-to=origin/server server
            Write-Host "✅ 已绑定更新源，之后每次启动酒馆会自动更新后端"
        } catch {
            Write-Host "⚠️ 绑定更新源失败（可能无法访问 GitHub），已保留本地内置后端，之后可重新运行本命令重试"
        } finally {
            Pop-Location
        }
    } else {
        git -C $pluginDir pull --ff-only -q 2>$null
    }
} else {
    Write-Host "⚠️ 未检测到 git，无法启用后端自动更新；请安装 git 后重新运行本命令"
}

Write-Host "📦 正在安装后端依赖 (npm install --omit=dev)..."
Push-Location $pluginDir
try {
    npm install --omit=dev --no-audit --no-fund
} finally {
    Pop-Location
}

$cfgFile = Join-Path $stRoot "config.yaml"
if (Test-Path -LiteralPath $cfgFile) {
    $cfgRaw = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8
    if ($cfgRaw -match '(?m)^\s*enableServerPlugins:\s*true\b') {
        Write-Host "✅ config.yaml 已开启 enableServerPlugins: true"
    } else {
        $bak = "$cfgFile.bak"
        if (-not (Test-Path -LiteralPath $bak)) { Copy-Item -LiteralPath $cfgFile -Destination $bak }
        if ($cfgRaw -match '(?m)^\s*#?\s*enableServerPlugins:.*$') {
            $cfgRaw = [regex]::Replace($cfgRaw, '(?m)^\s*#?\s*enableServerPlugins:.*$', 'enableServerPlugins: true')
        } else {
            $cfgRaw = $cfgRaw.TrimEnd() + "`r`nenableServerPlugins: true`r`n"
        }
        Set-Content -LiteralPath $cfgFile -Value $cfgRaw -Encoding UTF8 -NoNewline
        Write-Host "✅ 已自动在 config.yaml 中开启 enableServerPlugins: true"
    }
}

if (Test-Path -LiteralPath $cfgFile) {
    $cfgRaw2 = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8
    if ($cfgRaw2 -match '(?m)^\s*#?\s*enableServerPluginsAutoUpdate:.*$') {
        $cfgRaw2 = [regex]::Replace($cfgRaw2, '(?m)^\s*#?\s*enableServerPluginsAutoUpdate:.*$', 'enableServerPluginsAutoUpdate: true')
    } else {
        $cfgRaw2 = $cfgRaw2.TrimEnd() + "`r`nenableServerPluginsAutoUpdate: true`r`n"
    }
    Set-Content -LiteralPath $cfgFile -Value $cfgRaw2 -Encoding UTF8 -NoNewline
    Write-Host "✅ 已开启 enableServerPluginsAutoUpdate: true"
}

Write-Host ""
Write-Host "🎉 酒馆伴侣后端助手安装配置完成！请重启 SillyTavern 并刷新网页。"
