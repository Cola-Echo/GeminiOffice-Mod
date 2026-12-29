<#
.SYNOPSIS
Sync modified sources into an existing GeminiOffice or GeminiOffice-Mod installation.
Creates a timestamped backup of overwritten files first and never touches user state/profiles.
#>
param(
    [string]$TargetRoot,
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

$SourceRoot = $PSScriptRoot
if (!$PSBoundParameters.ContainsKey('TargetRoot')) {
    $installed = @('GeminiOffice-Mod', 'GeminiOffice' | ForEach-Object { Join-Path $env:LOCALAPPDATA $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Container })
    if ($installed.Count -ne 1) {
        throw '请用 -TargetRoot 指定安装目录。仅检测到 GeminiOffice-Mod 或 GeminiOffice 其中一个目录时才能自动选择。'
    }
    $TargetRoot = $installed[0]
}
if (!(Test-Path -LiteralPath $TargetRoot -PathType Container)) {
    throw "未找到目标安装目录：$TargetRoot。请通过 -TargetRoot 指定已安装的目录。"
}

$Files = @(
    'guard-server.mjs',
    'image-wire.mjs',
    'install-project-host.ps1',
    'policy.mjs',
    'service-process.ps1',
    'start.ps1',
    'stop.ps1',
    'tool-catalog.mjs',
    'auto-insert/manifest.json',
    'auto-insert/apply-update.html',
    'auto-insert/apply-update.js',
    'auto-insert/browser-data.js',
    'auto-insert/browser-dom-kernel.js',
    'auto-insert/browser-review.js',
    'auto-insert/browser-tools.js',
    'auto-insert/business-bridge.js',
    'auto-insert/business-native.js',
    'auto-insert/business-site.js',
    'auto-insert/card-studio.html',
    'auto-insert/card-studio.css',
    'auto-insert/card-studio.js',
    'auto-insert/context-background.js',
    'auto-insert/daily-cdp.js',
    'auto-insert/daily-content.js',
    'auto-insert/daily-native.js',
    'auto-insert/history-background.js',
    'auto-insert/notify-background.js',
    'auto-insert/work-origin.js',
    'cua-v2/card-studio-api.mjs',
    'cua-v2/native-gateway.mjs',
    'cua-v2/executor-client.mjs',
    'cua-v2/executor-server.mjs',
    'cua-v2/external-mcp.mjs',
    'cua-v2/media-relay.mjs',
    'cua-v2/code-diagnostics.mjs',
    'cua-v2/work-browser.mjs',
    'cua-v2/subagent-profiles.mjs',
    'cua-v2/subagent-runner.mjs',
    'cua-v2/subagent-manager.mjs',
    'cua-v2/swarm-board.mjs',
    'cua-v2/watch-engine.mjs',
    'cua-v2/receipt-minifier.mjs',
    'cua-v2/sdk-bridge-server.mjs',
    'office/LocalMediaHost.cs',
    'office/ProjectFolderHost.cs',
    'office/server.mjs',
    'office/read-worker.mjs',
    'office/apply_patch.py',
    'office/pty_sessions.py',
    'office/sdk_bridge.py',
    'office/py_repl.py',
    'office/worker.py',
    'office/project_space.py',
    'office/code_checks.py',
    'office/code_project.py',
    'office/file_ops.py',
    'office/reports.py',
    'office/gemini_office.py'
)

$Manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $SourceRoot 'auto-insert/manifest.json') | ConvertFrom-Json
$Files += @(
    $Manifest.content_scripts.js
    $Manifest.content_scripts.css
    $Manifest.background.service_worker
    $Manifest.action.default_popup
    $Manifest.web_accessible_resources.resources
) | Sort-Object -Unique | ForEach-Object { "auto-insert/$_" }

$BuiltinSkillsDir = Join-Path $SourceRoot 'office/builtin_skills'
if (Test-Path -LiteralPath $BuiltinSkillsDir) {
    $BuiltinFiles = Get-ChildItem -LiteralPath $BuiltinSkillsDir -Recurse -File |
        Where-Object { $_.FullName -notmatch '[\\/]__pycache__[\\/]' -and $_.Extension -notin @('.pyc', '.pyo') } |
        ForEach-Object {
            $_.FullName.Substring($SourceRoot.Length).TrimStart('\', '/') -replace '\\', '/'
        }
    $Files = @($Files + $BuiltinFiles)
}

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupDir = Join-Path $TargetRoot ("backup-before-mod-$Stamp")

Write-Output "Source: $SourceRoot"
Write-Output "Target: $TargetRoot"
if ($DryRun) { Write-Output "[DRY RUN] No files will be modified." }

foreach ($rel in $Files) {
    $src = Join-Path $SourceRoot $rel
    $dst = Join-Path $TargetRoot $rel
    if (!(Test-Path -LiteralPath $src)) { throw "源文件缺失：$src" }
    if ($DryRun) {
        Write-Output "  [SYNC] $rel"
        continue
    }
    if (Test-Path -LiteralPath $dst) {
        $bak = Join-Path $BackupDir $rel
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $bak) | Out-Null
        Copy-Item -LiteralPath $dst -Destination $bak -Force
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
    Write-Output "  [OK] $rel"
}

if (-not $DryRun) {
    Write-Output ""
    Write-Output "同步完成！原文件已备份至：$BackupDir"
    Write-Output "请执行以下两步生效："
    Write-Output "1. 重启本机 GeminiOffice 执行器（或运行 stop.ps1 后再运行 start.ps1）"
    Write-Output "2. 在 Chrome/Edge 扩展页（chrome://extensions 或 edge://extensions）点击「刷新」重新加载 auto-insert 扩展"
}
