param([string]$RuntimeRoot=$PSScriptRoot)
$ErrorActionPreference='Stop'
$localRoot=(Resolve-Path -LiteralPath $RuntimeRoot).Path
$venvRoot=Join-Path $localRoot 'office-python'
$python=Join-Path $venvRoot 'Scripts\python.exe'
$configFile=Join-Path $localRoot 'backends.json'

function Resolve-BasePython([string]$Root,[string]$VenvDir,[string]$BackendsPath) {
    $candidates=@()
    if ($env:GEMINI_OFFICE_PYTHON) { $candidates += $env:GEMINI_OFFICE_PYTHON }
    if (Test-Path -LiteralPath $BackendsPath -PathType Leaf) {
        try {
            $parsed=Get-Content -Raw -Encoding UTF8 -LiteralPath $BackendsPath | ConvertFrom-Json
            if ($parsed.mcpServers -and $parsed.mcpServers.office -and $parsed.mcpServers.office.env -and $parsed.mcpServers.office.env.GEMINI_OFFICE_PYTHON) {
                $candidates += [string]$parsed.mcpServers.office.env.GEMINI_OFFICE_PYTHON
            }
        } catch {}
    }
    $ptrFile=Join-Path $Root 'office\project-python.txt'
    if (Test-Path -LiteralPath $ptrFile -PathType Leaf) {
        try {
            $ptr=(Get-Content -Raw -Encoding UTF8 -LiteralPath $ptrFile).Trim().TrimStart([char]0xFEFF)
            if ($ptr) { $candidates += $ptr }
        } catch {}
    }
    foreach ($cmd in @(Get-Command python.exe -All -CommandType Application -ErrorAction SilentlyContinue)) {
        if ($cmd.Source -and $cmd.Source -notlike '*\Microsoft\WindowsApps\*') {
            $candidates += $cmd.Source
        }
    }
    $pyLauncher=Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pyLauncher) {
        try {
            $prevEa=$ErrorActionPreference
            $ErrorActionPreference='Continue'
            try {
                $found=(& $pyLauncher.Source -3 -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1)
                if ($LASTEXITCODE -eq 0 -and $found) { $candidates += $found.Trim() }
            } finally {
                $ErrorActionPreference=$prevEa
            }
        } catch {}
    }
    $venvPrefix=$VenvDir.TrimEnd('\') + '\'
    foreach ($cand in $candidates) {
        if (!$cand) { continue }
        $trimmed=$cand.Trim()
        if (!(Test-Path -LiteralPath $trimmed -PathType Leaf)) { continue }
        $full=(Get-Item -LiteralPath $trimmed).FullName
        if ($full.StartsWith($venvPrefix,[StringComparison]::OrdinalIgnoreCase)) { continue }
        return $full
    }
    throw 'Could not locate a base Python 3 interpreter to bootstrap office-python.'
}

if (!(Test-Path -LiteralPath $python -PathType Leaf)) {
    $basePython=Resolve-BasePython $localRoot $venvRoot $configFile
    & $basePython -m venv --system-site-packages $venvRoot
    if ($LASTEXITCODE) {throw 'Office Python environment creation failed.'}
}
$required=@(
    'python-pptx==1.0.2',
    'duckdb==2.0.0',
    'psutil==7.2.2',
    'pywin32==312',
    'uiautomation==2.0.29',
    'rapidocr-onnxruntime==1.4.4',
    'onnxruntime==1.29.0',
    'windows-capture==2.0.1',
    'httpx==0.28.1',
    'openpyxl==3.1.5',
    'python-docx==1.2.0',
    'PyMuPDF==1.28.2',
    'Pillow==12.1.1',
    'beautifulsoup4==4.15.0',
    'lxml==6.0.2',
    'PyYAML==6.0.3'
)
$checkVersions=@'
import importlib.metadata as metadata
import sys
for spec in sys.argv[1:]:
    name, required = spec.split('==', 1)
    try:
        if metadata.version(name) != required:
            sys.exit(1)
    except metadata.PackageNotFoundError:
        sys.exit(1)
'@
& $python -I -c $checkVersions @required
if ($LASTEXITCODE) {
    & $python -I -m pip --isolated --disable-pip-version-check install --only-binary=:all: @required
    if ($LASTEXITCODE) {throw 'Office package installation failed.'}
}
$bundle=Join-Path $localRoot 'office\vendor'
$analysisLock=Join-Path $bundle 'analysis-wheels.txt'
if (Test-Path -LiteralPath $analysisLock -PathType Leaf) {
    $specs=@(Get-Content -LiteralPath $analysisLock | Where-Object {$_ -match '^[a-z]'} | ForEach-Object {($_ -split ' ')[0]})
    if ($specs.Count) {
        & $python -I -c $checkVersions @specs
        if ($LASTEXITCODE) {
            & $python -I -m pip --isolated --disable-pip-version-check install --only-binary=:all: --require-hashes -r $analysisLock
            if ($LASTEXITCODE) {Write-Warning '可选的 pandas 和 matplotlib 未完成安装，本机可用包以作业回执为准。'}
        }
    }
}
$xlrdWheel=Join-Path $bundle 'xlrd-2.0.2-py2.py3-none-any.whl'
& $python -I -c "import xlrd; assert xlrd.__version__=='2.0.2'" 2>$null
if ($LASTEXITCODE) {
    if (Test-Path -LiteralPath $xlrdWheel -PathType Leaf) {
        & $python -I -m pip --isolated --disable-pip-version-check install --no-deps --no-index $xlrdWheel
    } else {
        & $python -I -m pip --isolated --disable-pip-version-check install --only-binary=:all: xlrd==2.0.2
    }
    if ($LASTEXITCODE) {throw 'Office xlrd installation failed.'}
}
$target=Join-Path $bundle 'rg.exe'
if (!(Test-Path -LiteralPath $target -PathType Leaf)) {
    $command=Get-Command rg.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $fallback=Join-Path $env:LOCALAPPDATA 'GeminiOffice\office\vendor\rg.exe'
    $scriptFallback=Join-Path $PSScriptRoot 'office\vendor\rg.exe'
    $rgSource=if ($command) { $command.Source }
        elseif (Test-Path -LiteralPath $fallback -PathType Leaf) { $fallback }
        elseif (Test-Path -LiteralPath $scriptFallback -PathType Leaf) { $scriptFallback }
        else { $null }
    if ($rgSource) {
        $null=New-Item -ItemType Directory -Path $bundle -Force
        Copy-Item -LiteralPath $rgSource -Destination $target
        if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $rgSource).Hash) {throw 'ripgrep copy verification failed.'}
    } else {
        Write-Warning 'ripgrep (rg.exe) not found on PATH or in existing GeminiOffice installation; project search will fall back to Python search.'
    }
}
if (Test-Path -LiteralPath $target -PathType Leaf) {
    & $target --version | Select-Object -First 1
}
& $python -I -c "import pptx,duckdb,psutil,xlrd,win32gui,win32process,uiautomation,rapidocr_onnxruntime,windows_capture,httpx,openpyxl,docx,pymupdf,PIL,bs4,lxml,yaml; assert psutil.Process().exe(); print('python-pptx',pptx.__version__,'DuckDB',duckdb.__version__,'psutil',psutil.__version__,'xlrd',xlrd.__version__)"
if ($LASTEXITCODE) {throw 'Office packages could not be imported.'}
& $python -I (Join-Path $localRoot 'cua-v2\icon_model.py') --directory (Join-Path $localRoot 'models')
if ($LASTEXITCODE) {throw 'Pinned icon model verification failed.'}
$web = Join-Path $localRoot 'cua-v2\browser-deps'
$package = Get-Content -LiteralPath (Join-Path $web 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$module = Join-Path $web 'node_modules\playwright-core\package.json'
$wanted = $package.dependencies.'playwright-core'
if (!(Test-Path -LiteralPath $module) -or (Get-Content -LiteralPath $module -Raw -Encoding UTF8 | ConvertFrom-Json).version -ne $wanted) {
    & npm.cmd ci --prefix $web --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) {throw 'Pinned Playwright installation failed.'}
}

# The window engine no longer consults the pre-1.19 driver setting.
if (Test-Path -LiteralPath $configFile -PathType Leaf) {
    $backendConfig = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $driverEnv = if ($backendConfig.mcpServers -and $backendConfig.mcpServers.windows) { $backendConfig.mcpServers.windows.env } else { $null }
    if ($driverEnv -and $driverEnv.PSObject.Properties['GEMINI_OFFICE_WINDOWS_DRIVER']) {
        $driverEnv.PSObject.Properties.Remove('GEMINI_OFFICE_WINDOWS_DRIVER')
        $backupDir = Join-Path $localRoot 'backups'
        $null = New-Item -ItemType Directory -Path $backupDir -Force
        $savedConfig = Join-Path $backupDir ('backends-before-driver-migration-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.json')
        $tempConfig = Join-Path $localRoot ('backends-' + [Guid]::NewGuid() + '.tmp')
        try {
            [IO.File]::WriteAllText($tempConfig,($backendConfig | ConvertTo-Json -Depth 50),[Text.UTF8Encoding]::new($false))
            [IO.File]::Replace($tempConfig,$configFile,$savedConfig)
        } finally {
            if (Test-Path -LiteralPath $tempConfig) {Remove-Item -LiteralPath $tempConfig}
        }
    }
}
