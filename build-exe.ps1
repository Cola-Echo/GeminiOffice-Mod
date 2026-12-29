param(
  [string]$OutExe = "",
  [switch]$Lite,
  [switch]$StageOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$distDir = Join-Path $root 'dist'
$stageDir = Join-Path $distDir 'stage'
$stubCs = Join-Path $root 'installer\SetupStub.cs'
$stubExe = Join-Path $distDir 'SetupStub.exe'
$payloadZip = Join-Path $distDir 'payload.zip'

if (-not $OutExe) {
  $exeName = if ($Lite) { 'GeminiOffice-Mod-Lite-Setup.exe' } else { 'GeminiOffice-Mod-Setup.exe' }
  $OutExe = Join-Path $distDir $exeName
}

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  throw "未找到 Windows 内置 C# 编译器: $csc"
}

Write-Host "[1/4] 清理并准备打包暂存目录..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

# Strictly exclude secrets, runtime history, git metadata, and caches
$excludeDirs = @(
  '.git', 'state', 'office-jobs', 'dist', '.work-profile', '.gemini-worktrees', '__pycache__',
  'office\companion-receipts', 'installer'
)
if ($Lite) {
  $excludeDirs += @('office-python', 'node_modules', 'tools', 'cua-v2\browser-deps', 'licenses')
}
$excludeFiles = @(
  'runtime-audit*.jsonl', 'runtime-audit.rotation.lock', 'runtime-policy.json', 'work-browser-owner.json',
  'desktop-handoff.txt', 'desktop-stop.txt', 'desktop-stop-generation.txt',
  'companion-loaded.json', 'companion-page-ready.json',
  'com.gemini_office.folders.json', 'com.gemini_office.folders.json.previous',
  'project-node.txt', 'project-python.txt', '.executor-startup.err', '.work-pages-startup.err',
  '*.pyc', '*.log', '*.tmp', '*.bak', '*.previous', 'build-exe.ps1'
)

$roboArgs = @(
  $root, $stageDir, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP',
  '/XD'
) + ($excludeDirs | ForEach-Object { Join-Path $root $_ }) + @(
  '/XF'
) + $excludeFiles

Write-Host "[2/4] 复制纯净文件（自动排除 state 密钥、office-jobs、.git 等隐私/运行态目录）..." -ForegroundColor Cyan
& robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 8) {
  throw "robocopy 复制失败，退出码: $LASTEXITCODE"
}

if ($Lite) {
  $packages = npm.cmd --prefix $root query '.prod:not(:extraneous)' --offline --logs-max=0 | Out-String | ConvertFrom-Json
  if ($LASTEXITCODE) { throw '无法读取本地 npm 生产依赖清单。' }
  foreach ($package in $packages) {
    if ($package.location -notlike 'node_modules/*') { continue }
    $destination = Join-Path $stageDir $package.location
    New-Item -ItemType Directory -Force -Path $destination | Out-Null
    Get-ChildItem -LiteralPath $package.path -Force |
      Where-Object { $_.Name -ne 'node_modules' } |
      Copy-Item -Destination $destination -Recurse -Force
  }
  npm.cmd --prefix $stageDir ls --omit=dev --all --offline --logs-max=0 | Out-Null
  if ($LASTEXITCODE) { throw '轻量版生产依赖不完整，请先在源码目录安装 package.json 声明的依赖。' }
}

# Double-check zero secrets, rotated audit logs, or local user policy overrides leaked into stage
foreach ($forbidden in @('state', 'office-jobs', '.git', 'runtime-audit.jsonl', 'runtime-audit.rotation.lock', 'runtime-policy.json', 'desktop-handoff.txt')) {
  $p = Join-Path $stageDir $forbidden
  if (Test-Path $p) { Remove-Item -Recurse -Force $p }
}
Get-ChildItem -LiteralPath $stageDir -Filter 'runtime-audit*' -File -Force -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -ine 'runtime-audit.mjs'
} | Remove-Item -Force
# Keep only the exact content-addressed ProjectFolderHost-<hostHash>-<auxHash>.exe + .sha256 matching C# sources
$stageOffice = Join-Path $stageDir 'office'
if (Test-Path $stageOffice) {
  $csHost = (Get-FileHash (Join-Path $stageOffice 'ProjectFolderHost.cs')).Hash.Substring(0, 12)
  $csAuxConcat = ((Get-FileHash (Join-Path $stageOffice 'BrowserPipe.cs')).Hash +
                  (Get-FileHash (Join-Path $stageOffice 'ToastNotifier.cs')).Hash +
                  (Get-FileHash (Join-Path $stageOffice 'LocalMediaHost.cs')).Hash +
                  (Get-FileHash (Join-Path $stageOffice 'CuaHudOverlay.cs')).Hash)
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    $csAux = ([BitConverter]::ToString($sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes($csAuxConcat))) -replace '-', '').Substring(0, 12)
  } finally {
    $sha256.Dispose()
  }
  $expectedBase = "ProjectFolderHost-$csHost-$csAux.exe"
  Get-ChildItem -LiteralPath $stageOffice -Filter 'ProjectFolderHost-*' -File | Where-Object {
    $_.Name -ine $expectedBase -and $_.Name -ine "$expectedBase.sha256"
  } | Remove-Item -Force
  if (!(Test-Path -LiteralPath (Join-Path $stageOffice $expectedBase) -PathType Leaf)) {
    throw "打包校验失败：未找到与当前 C# 源码匹配的预编译宿主组件 ($expectedBase)，请先运行 install-project-host.ps1"
  }
}
# Reset default permission tier for fresh recipients to safe supervised mode
[System.IO.File]::WriteAllText((Join-Path $stageDir 'desktop-access.txt'), 'supervised', (New-Object System.Text.UTF8Encoding($false)))

# Verify critical runtime entrypoints were never accidentally excluded from stage
foreach ($requiredRel in @(
  'runtime-audit.mjs',
  'policy.mjs',
  'tool-catalog.mjs',
  'start.ps1',
  'stop.ps1',
  'install-project-host.ps1',
  'node_modules\@modelcontextprotocol\sdk\dist\esm\server\index.js',
  'node_modules\@modelcontextprotocol\sdk\dist\esm\server\stdio.js',
  'cua-v2\executor-client.mjs',
  'cua-v2\executor-server.mjs',
  'cua-v2\native-gateway.mjs',
  'cua-v2\swarm-board.mjs',
  'cua-v2\card-studio-api.mjs',
  'office\server.mjs',
  'office\read-worker.mjs',
  'auto-insert\manifest.json',
  'auto-insert\swarm-client.js',
  'auto-insert\swarm-panel.js',
  'auto-insert\card-studio.html',
  'auto-insert\card-studio.css',
  'auto-insert\card-studio.js',
  'office\builtin_skills\sillytavern-card\SKILL.md',
  'office\builtin_skills\sillytavern-card\scripts\run.py',
  'office\builtin_skills\sillytavern-card\references\worldbook-ccv3.md',
  'office\builtin_skills\sillytavern-card\references\mvu-frontend-regex.md',
  'office\builtin_skills\sillytavern-card\references\anti-ai-voice.md',
  'office\builtin_skills\sillytavern-card\references\card-and-worldbook-formats.md',
  'office\builtin_skills\sillytavern-card\references\nsfw-intimate-format.md'
)) {
  $reqPath = Join-Path $stageDir $requiredRel
  if (!(Test-Path -LiteralPath $reqPath -PathType Leaf)) {
    throw "打包校验失败：关键运行文件缺失 ($requiredRel)"
  }
}

if ($StageOnly) {
  Write-Host "暂存目录已就绪: $stageDir" -ForegroundColor Green
  exit 0
}

Write-Host "[3/4] 编译单文件安装器引导程序并压缩载荷..." -ForegroundColor Cyan
& $csc /nologo /optimize+ /target:winexe /platform:x64 `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll `
  "/out:$stubExe" "$stubCs"
if ($LASTEXITCODE -ne 0) {
  throw "csc 编译 SetupStub.cs 失败"
}

if (Test-Path $payloadZip) { Remove-Item -Force $payloadZip }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $stageDir,
  $payloadZip,
  [System.IO.Compression.CompressionLevel]::Fastest,
  $false
)

Write-Host "[4/4] 封装单文件自解压安装器: $OutExe ..." -ForegroundColor Cyan
if (Test-Path $OutExe) { Remove-Item -Force $OutExe }
$outFs = [System.IO.File]::Open($OutExe, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
try {
  $stubBytes = [System.IO.File]::ReadAllBytes($stubExe)
  $outFs.Write($stubBytes, 0, $stubBytes.Length)
  $zipStart = [int64]$outFs.Position

  $zipFs = [System.IO.File]::OpenRead($payloadZip)
  try {
    $zipFs.CopyTo($outFs)
  } finally {
    $zipFs.Dispose()
  }

  $offsetBytes = [System.BitConverter]::GetBytes($zipStart)
  $magicBytes = [System.Text.Encoding]::ASCII.GetBytes('GOFXZIP1')
  $outFs.Write($offsetBytes, 0, $offsetBytes.Length)
  $outFs.Write($magicBytes, 0, $magicBytes.Length)
} finally {
  $outFs.Dispose()
}

# Clean up intermediate build files
Remove-Item -Force $stubExe, $payloadZip -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue

$fi = Get-Item $OutExe
$sizeMb = [Math]::Round($fi.Length / 1MB, 2)
Write-Host "打包完成: $($fi.FullName) ($sizeMb MB)" -ForegroundColor Green
