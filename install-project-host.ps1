param(
    [string]$RuntimeRoot = $PSScriptRoot,
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [ValidatePattern('^[a-p]{32}$')][string]$PreviousExtensionId,
    [switch]$BuildOnly,
    [switch]$ApplyBrowserUpdate,
    [switch]$RequireAck,
    [switch]$AllowDuplicateExtensionIds,
    [switch]$DisableSilentReload,
    [switch]$ForceRebind,
    [switch]$SkipRegistry,
    [ValidatePattern('^(Default|Profile [0-9]+)$')][string]$ProfileDirectory = 'Default'
)
$ErrorActionPreference = 'Stop'
$_sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
foreach ($_sysDir in @((Join-Path $_sysRoot 'System32'), $_sysRoot, (Join-Path $_sysRoot 'System32\Wbem'), (Join-Path $_sysRoot 'System32\WindowsPowerShell\v1.0'))) {
    if ((Test-Path -LiteralPath $_sysDir) -and (($env:PATH -split ';') -notcontains $_sysDir)) {
        $env:PATH = "$_sysDir;$env:PATH"
    }
}
function Read-CompanionAck([string]$Path) {
    $reader = $null
    try {
        # The native host publishes a complete JSON file using File.Replace.
        $sharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
        $reader = [IO.StreamReader]::new([IO.File]::Open($Path, 'Open', 'Read', $sharing))
        return ($reader.ReadToEnd() | ConvertFrom-Json)
    } catch [IO.IOException] {
        return $null
    } finally {
        if ($reader) { $reader.Dispose() }
    }
}
$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$extDir = Join-Path $runtime 'auto-insert'
$browserLauncher = Join-Path $runtime 'browser-launch.ps1'
if (Test-Path -LiteralPath $browserLauncher -PathType Leaf) { . $browserLauncher }
else {
    function Get-InstalledOfficeBrowsers {
        $specs = @(
            @{brand='chrome';  exe='chrome.exe';  rel='Google\Chrome\Application\chrome.exe';          userData='Google\Chrome\User Data'},
            @{brand='edge';    exe='msedge.exe';  rel='Microsoft\Edge\Application\msedge.exe';         userData='Microsoft\Edge\User Data'},
            @{brand='brave';   exe='brave.exe';   rel='BraveSoftware\Brave-Browser\Application\brave.exe'; userData='BraveSoftware\Brave-Browser\User Data'},
            @{brand='vivaldi'; exe='vivaldi.exe'; rel='Vivaldi\Application\vivaldi.exe';               userData='Vivaldi\User Data'}
        )
        $roots = @($env:ProgramFiles,[Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),$env:LOCALAPPDATA) | Where-Object { $_ }
        foreach ($spec in $specs) {
            $found = $null
            foreach ($root in $roots) {
                $candidate = Join-Path $root $spec.rel
                if (Test-Path -LiteralPath $candidate -PathType Leaf) { $found = $candidate; break }
            }
            if (!$found) {
                foreach ($hive in 'HKCU:','HKLM:') {
                    $regPath = "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$($spec.exe)"
                    if (Test-Path -LiteralPath $regPath) {
                        $val = (Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue).'(default)'
                        if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) { $found = $val; break }
                    }
                }
            }
            if ($found) {
                [pscustomobject]@{
                    brand    = $spec.brand
                    exe      = $found
                    userData = Join-Path $env:LOCALAPPDATA $spec.userData
                }
            }
        }
    }
    function Get-OfficeExtensionId([string]$ExtensionDir) {
        $resolved = (Get-Item -LiteralPath $ExtensionDir).FullName.TrimEnd('\','/')
        $manifestPath = Join-Path $resolved 'manifest.json'
        $keyBase64 = $null
        if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
            $m = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
            if ($m.key) { $keyBase64 = [string]$m.key }
        }
        if ($keyBase64) {
            $bytes = [Convert]::FromBase64String($keyBase64)
        } else {
            if ($resolved.Length -ge 2 -and $resolved[1] -eq ':') {
                $resolved = $resolved.Substring(0,1).ToUpperInvariant() + $resolved.Substring(1)
            }
            $bytes = [Text.Encoding]::Unicode.GetBytes($resolved)
        }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $fingerprint = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
        return (-join @(foreach ($byte in $fingerprint[0..15]) {
            [char](97 + ($byte -shr 4))
            [char](97 + ($byte -band 15))
        }))
    }
}
$extensionManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extDir 'manifest.json') | ConvertFrom-Json
$derivedId = Get-OfficeExtensionId $extDir
if ($ExtensionId -and $ExtensionId -ne $derivedId) {throw 'Extension ID differs from manifest/path derived ID.'}
$ExtensionId = $derivedId
$office = Join-Path $runtime 'office'
$pythonPath = Join-Path $runtime 'office-python\Scripts\python.exe'
if (Test-Path -LiteralPath $pythonPath -PathType Leaf) {
    $python = (Get-Item -LiteralPath $pythonPath).FullName
} else {
    $python = $null
    $pyCmd = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Where-Object {
        $_.Source -notlike '*\WindowsApps\python.exe'
    } | Select-Object -First 1
    if ($pyCmd) {
        $python = $pyCmd.Source
    } else {
        $pyLauncher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($pyLauncher) {
            try {
                $resolvedPy = (& $pyLauncher.Source -3 -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1)
                if ($resolvedPy -and (Test-Path -LiteralPath $resolvedPy.Trim() -PathType Leaf)) {
                    $python = (Get-Item -LiteralPath $resolvedPy.Trim()).FullName
                }
            } catch {}
        }
    }
    if (!$python) {
        throw "未找到内置 Python ($pythonPath)，且系统中未检测到可用的 Python 3 环境。请使用完整版安装包或先安装 Python 3。"
    }
}
$null = Get-Item -LiteralPath (Join-Path $office 'project_space.py')
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$hostSource = Join-Path $office 'ProjectFolderHost.cs'
$pipeSource = Join-Path $office 'BrowserPipe.cs'
$toastSource = Join-Path $office 'ToastNotifier.cs'
$mediaSource = Join-Path $office 'LocalMediaHost.cs'
$hudSource = Join-Path $office 'CuaHudOverlay.cs'
$hostFullHash = (Get-FileHash -LiteralPath $hostSource).Hash
$pipeFullHash = (Get-FileHash -LiteralPath $pipeSource).Hash
$toastFullHash = (Get-FileHash -LiteralPath $toastSource).Hash
$mediaFullHash = (Get-FileHash -LiteralPath $mediaSource).Hash
$hudFullHash = (Get-FileHash -LiteralPath $hudSource).Hash
$executable = Join-Path $office 'ProjectFolderHost.exe'
if (!$BuildOnly) {
    # Edge may still hold the previous browser pipe executable open.
    # Keep the two-segment <12hex>-<12hex> naming expected by executor-client.mjs.
    $hostHash = $hostFullHash.Substring(0,12)
    $shaAux = [Security.Cryptography.SHA256]::Create()
    try {
        $auxBytes = $shaAux.ComputeHash([Text.Encoding]::UTF8.GetBytes($pipeFullHash + $toastFullHash + $mediaFullHash + $hudFullHash))
        $auxHash = ([BitConverter]::ToString($auxBytes) -replace '-','').Substring(0,12)
    } finally { $shaAux.Dispose() }
    $executable = Join-Path $office "ProjectFolderHost-$hostHash-$auxHash.exe"
}
$temporary = Join-Path $office ('ProjectFolderHost-' + [guid]::NewGuid() + '.exe')
$manifest = Join-Path $office 'com.gemini_office.folders.json'
$keys = @('Google\Chrome','Microsoft\Edge','BraveSoftware\Brave-Browser','Vivaldi') |
    ForEach-Object {"Software\$_\NativeMessagingHosts\com.gemini_office.folders"}
$hive = [Microsoft.Win32.Registry]::CurrentUser
if (!$BuildOnly -and !$SkipRegistry -and !$ForceRebind) {
  foreach ($key in $keys) {
    $previous = $hive.OpenSubKey($key)
    if ($previous) {
        try {
            $registered = $previous.GetValue('')
            if ($registered -and $registered -ne $manifest) { throw "Native host name already belongs to $registered" }
        } finally { $previous.Dispose() }
    }
  }
}
$sourceStamp = $hostFullHash + $pipeFullHash + $toastFullHash + $mediaFullHash + $hudFullHash
$stampPath = "$executable.sha256"
$currentStamp = if ((Test-Path -LiteralPath $executable) -and (Test-Path -LiteralPath $stampPath)) {
    $sourceStamp + (Get-FileHash -LiteralPath $executable).Hash
}
try {
    if (!$currentStamp -or $currentStamp -ne [IO.File]::ReadAllText($stampPath)) {
        $cscOut = & $compiler /nologo /target:exe /optimize+ "/out:$temporary" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $hostSource $pipeSource $toastSource $mediaSource $hudSource 2>&1
        if ($LASTEXITCODE -ne 0) {
            $detail = (@($cscOut | ForEach-Object { $_.ToString() }) -join "`n").Trim()
            throw ("Project folder host compilation failed.`n" + $detail)
        }
        Move-Item -LiteralPath $temporary -Destination $executable -Force
        [IO.File]::WriteAllText($stampPath, $sourceStamp + (Get-FileHash -LiteralPath $executable).Hash)
    }
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $office 'project-python.txt'), $python, $utf8)
$bundledNode = Join-Path $runtime 'tools\node\node.exe'
if (Test-Path -LiteralPath $bundledNode -PathType Leaf) {
    $nodeExePath = (Get-Item -LiteralPath $bundledNode).FullName
} else {
    $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$nodeCmd) {
        throw "未找到内置 Node.js ($bundledNode)，且系统中未检测到可用的 Node.js 环境。请使用完整版安装包或先安装 Node.js。"
    }
    $nodeExePath = $nodeCmd.Source
}
[IO.File]::WriteAllText((Join-Path $office 'project-node.txt'), $nodeExePath, $utf8)
$origins = @("chrome-extension://$ExtensionId/")
function Get-BrowserProfileDirectories([string]$UserDataDir, [string]$PreferredProfile) {
    $profiles = @()
    if ($PreferredProfile) { $profiles += $PreferredProfile }
    if ($UserDataDir -and (Test-Path -LiteralPath $UserDataDir -PathType Container)) {
        foreach ($d in @(Get-ChildItem -LiteralPath $UserDataDir -Directory -ErrorAction SilentlyContinue |
            Where-Object {
                $_.Name -notin @('System Profile','Guest Profile') -and (
                    $_.Name -eq 'Default' -or
                    $_.Name -match '^Profile [0-9]+$' -or
                    (Test-Path -LiteralPath (Join-Path $_.FullName 'Preferences') -PathType Leaf) -or
                    (Test-Path -LiteralPath (Join-Path $_.FullName 'Secure Preferences') -PathType Leaf)
                )
            })) {
            if ($d.Name -notin $profiles) { $profiles += $d.Name }
        }
    }
    return $profiles
}
function Test-BrowserHasExtension([string]$UserDataDir, [string]$ProfileDir, [string]$Id, [string]$ExtPath) {
    $normExt = $ExtPath.TrimEnd('\','/')
    $profilePath = Join-Path $UserDataDir $ProfileDir
    foreach ($fileName in 'Secure Preferences','Preferences') {
        $file = Join-Path $profilePath $fileName
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        try {
            $parsed = Read-CompanionAck $file
            $entry = if ($parsed) { $parsed.extensions.settings.$Id } else { $null }
            if ($entry -and $entry.path -and $entry.path.TrimEnd('\','/') -ieq $normExt -and !@($entry.disable_reasons | Where-Object { $_ }).Count) { return $true }
        } catch {}
    }
    return $false
}
function Get-ConflictingExtensionIds([string]$UserDataDir, [string]$ProfileDir, [string]$CanonicalId, [string]$ExtPath) {
    $normExt = $ExtPath.TrimEnd('\','/')
    $profilePath = Join-Path $UserDataDir $ProfileDir
    $conflicts = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($fileName in 'Secure Preferences','Preferences') {
        $file = Join-Path $profilePath $fileName
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        try {
            $parsed = Read-CompanionAck $file
            $settings = if ($parsed -and $parsed.extensions) { $parsed.extensions.settings } else { $null }
            if (!$settings) { continue }
            foreach ($prop in $settings.PSObject.Properties) {
                $id = [string]$prop.Name
                if (!$id -or $id -ieq $CanonicalId) { continue }
                $entry = $prop.Value
                if ($entry -and $entry.path -and $entry.path.TrimEnd('\','/') -ieq $normExt -and !@($entry.disable_reasons | Where-Object { $_ }).Count) {
                    $null = $conflicts.Add($id)
                }
            }
        } catch {}
    }
    return @($conflicts)
}
# Do NOT silently allowlist duplicate unpacked Chrome/Edge extension IDs pointing to the same auto-insert folder.
# Dual unpacked IDs run two ISOLATED content-script worlds in the same Gemini tab (causing double input & duplicate toasts).
$legacyId = 'kcggpjdfdnhhoeomgeconcjapcidadjd'
$keyedTransitionId = 'gpdnojehcncpejahmnggcneakiongjll'
$detectedDuplicateEntries = @()
if (!$BuildOnly) {
    $installedBrowsers = @(Get-InstalledOfficeBrowsers)
    foreach ($browser in $installedBrowsers) {
        $extPage = if ($browser.brand -eq 'edge') { 'edge://extensions' } else { 'chrome://extensions' }
        foreach ($prof in @(Get-BrowserProfileDirectories $browser.userData $ProfileDirectory)) {
            $foundIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
            foreach ($cid in @(Get-ConflictingExtensionIds $browser.userData $prof $ExtensionId $extDir)) {
                $null = $foundIds.Add($cid)
            }
            foreach ($cand in @($legacyId, $keyedTransitionId)) {
                if ($cand -ne $ExtensionId -and (Test-BrowserHasExtension $browser.userData $prof $cand $extDir)) {
                    $null = $foundIds.Add($cand)
                }
            }
            foreach ($dupId in $foundIds) {
                $detectedDuplicateEntries += [pscustomobject]@{
                    brand = $browser.brand
                    profile = $prof
                    stale_id = $dupId
                    extensions_url = $extPage
                }
            }
        }
    }
    if ($detectedDuplicateEntries.Count) {
        $dupSummary = (@($detectedDuplicateEntries | ForEach-Object { "$($_.brand) ($($_.profile), id=$($_.stale_id)): $($_.extensions_url)" }) -join '；')
        Write-Warning ("[DUPLICATE-EXTENSION-ID] 检测到同目录 ($extDir) 存在重复/冲突的已加载未打包扩展 ID（$dupSummary）。为防止 Chrome 双重输入与重复通知，com.gemini_office.folders.json 将仅保留规范 ID ($ExtensionId)（除非显式传入 -AllowDuplicateExtensionIds）。请立即打开对应浏览器扩展页移除冲突的旧卡片！")
    }
    if ($AllowDuplicateExtensionIds) {
        $explicitIds = @()
        if ($PreviousExtensionId -and $PreviousExtensionId -ne $ExtensionId) { $explicitIds += $PreviousExtensionId }
        foreach ($dup in $detectedDuplicateEntries) {
            if ($dup.stale_id -ne $ExtensionId -and $dup.stale_id -notin $explicitIds) { $explicitIds += $dup.stale_id }
        }
        foreach ($tid in $explicitIds) {
            $origin = "chrome-extension://$tid/"
            if ($origin -notin $origins) { $origins += $origin }
        }
    }
}
$definition = [ordered]@{name='com.gemini_office.folders'; description='Gemini local project folders'; path=$executable; type='stdio'; allowed_origins=$origins}
$nextManifest = "$manifest.$([guid]::NewGuid()).tmp"
try {
    [IO.File]::WriteAllText($nextManifest, ($definition | ConvertTo-Json), $utf8)
    if ([IO.File]::Exists($manifest)) {
        [IO.File]::Replace($nextManifest, $manifest, "$manifest.previous")
    } else {
        [IO.File]::Move($nextManifest, $manifest)
    }
} finally {
    if (Test-Path -LiteralPath $nextManifest -PathType Leaf) {
        Remove-Item -LiteralPath $nextManifest -Force -ErrorAction SilentlyContinue
    }
}
if (!$BuildOnly) {
  if (!$SkipRegistry) {
    # Note: Brave and Vivaldi read Google\Chrome\NativeMessagingHosts on Windows,
    # while Edge reads Microsoft\Edge (and falls back to Google\Chrome). Always
    # register Google\Chrome + Microsoft\Edge + vendor keys together.
    foreach ($key in $keys) {
      $registration = $hive.CreateSubKey($key)
      try { $registration.SetValue('', $manifest, [Microsoft.Win32.RegistryValueKind]::String) }
      finally { $registration.Dispose() }
    }
  }
  # Prune stale versioned ProjectFolderHost-<hash12>-<hash12>.exe binaries (keep current + 1 most recent previous).
  try {
    $currentExeName = [IO.Path]::GetFileName($executable)
    $versioned = @(Get-ChildItem -LiteralPath $office -Filter 'ProjectFolderHost-*.exe' -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^ProjectFolderHost-[0-9a-fA-F]{12}-[0-9a-fA-F]{12}\.exe$' -and $_.Name -ine $currentExeName } |
      Sort-Object LastWriteTimeUtc -Descending)
    foreach ($stale in @($versioned | Select-Object -Skip 1)) {
      try {
        Remove-Item -LiteralPath $stale.FullName -Force -ErrorAction Stop
        Remove-Item -LiteralPath ($stale.FullName + '.sha256') -Force -ErrorAction SilentlyContinue
      } catch {
        # Still held open by a live browser native port; will be pruned on next update.
      }
    }
  } catch {}
}
Write-Output $manifest
function Try-SilentCompanionReload($Browser, [string]$Version, [string]$Challenge, [string]$ReceiptDirectory) {
    if ($DisableSilentReload -or $env:GEMINI_OFFICE_SILENT_RELOAD -eq '0') { return $null }
    $clientScript = Join-Path $runtime 'cua-v2\executor-client.mjs'
    if (!(Test-Path -LiteralPath $clientScript -PathType Leaf)) { return $null }
    $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$nodeCmd) { return $null }
    $marker = Join-Path $ReceiptDirectory ($Challenge + '-loaded.json')
    $since = [DateTime]::UtcNow.AddSeconds(-2)
    $raw = $null
    try {
        $raw = & $nodeCmd.Source $clientScript --reload-extension $runtime $Version $Challenge $Browser.brand 2>$null
    } catch { return $null }
    if ($LASTEXITCODE -ne 0 -or !$raw) { return $null }
    $parsed = $null
    try { $parsed = ($raw -join "`n") | ConvertFrom-Json } catch { return $null }
    if (!$parsed -or !$parsed.ok -or ([int]$parsed.delivered_clients) -lt 1) { return $null }
    # Wait up to ~4.2 s for the silently reloaded extension SW to publish companion_loaded receipt.
    for ($i = 0; $i -lt 12; $i++) {
        $ack = Read-CompanionAck $marker
        if ($ack -and $ack.update_request -eq $Challenge -and $ack.browser_brand -eq $Browser.brand -and
            $ack.browser_instance -and $ack.version -eq $Version) {
            $loadedAt = $ack.utc -as [DateTimeOffset]
            if ($loadedAt -and $loadedAt.UtcDateTime -ge $since) {
                return $ack.browser_instance
            }
        }
        Start-Sleep -Milliseconds 350
    }
    return $null
}
function Confirm-CompanionBrowserUpdate($Browser, [string]$Version, [string]$ReceiptDirectory) {
    $challenge = [Guid]::NewGuid().ToString('N')
    $silentInstance = Try-SilentCompanionReload $Browser $Version $challenge $ReceiptDirectory
    if ($silentInstance) {
        return $silentInstance
    }
    $marker = Join-Path $ReceiptDirectory ($challenge + '-loaded.json')
    $pageMarker = Join-Path $ReceiptDirectory ($challenge + '-page.json')
    $arguments = @("--profile-directory=`"$($Browser.profile)`"", "chrome-extension://$($Browser.id)/apply-update.html?work=1&ack=$challenge")
    $since = [DateTime]::UtcNow
    Start-Process -FilePath $Browser.exe -ArgumentList $arguments -WindowStyle Hidden
    $instance = $null
    $retryAt = -1
    $polls = 100
    for ($i=0; $i -lt $polls; $i++) {
        if (!$instance) {
            $ack = Read-CompanionAck $marker
            if ($ack -and $ack.update_request -eq $challenge -and $ack.browser_brand -eq $Browser.brand -and
                $ack.browser_instance -and $ack.version -eq $Version) {
                $loadedAt = $ack.utc -as [DateTimeOffset]
                if ($loadedAt -and $loadedAt.UtcDateTime -ge $since) {
                    $instance = $ack.browser_instance
                    # Chrome's runtime.reload() can close its own apply-update tab immediately;
                    # reopen cleanly after ~4.2 s if the page receipt hasn't arrived yet.
                    $retryAt = $i + 12
                    $polls = [Math]::Max($polls, $retryAt + 1)
                }
            }
        }
        if ($instance) {
            $pageAck = Read-CompanionAck $pageMarker
            if ($pageAck -and $pageAck.update_request -eq $challenge -and $pageAck.browser_brand -eq $Browser.brand -and
                $pageAck.browser_instance -eq $instance -and $pageAck.version -eq $Version) {
                $retryAt = -1
                if ($pageAck.toolProvider -in @('native','compat') -and
                    (($pageAck.pageMode -eq 'tools' -and $pageAck.toolCount -gt 0) -or
                     ($pageAck.pageMode -eq 'chat' -and $null -ne $pageAck.toolCount -and $pageAck.toolCount -eq 0))) {
                    return $instance
                }
            } elseif ($i -eq $retryAt) {
                # runtime.reload() can close its own update tab. Allow ~4.2 s after loaded, then reopen it once.
                $retryAt = -1
                Start-Process -FilePath $Browser.exe -ArgumentList $arguments -WindowStyle Hidden
                $polls = $i + 100
            }
        }
        Start-Sleep -Milliseconds 350
    }
}
if ($ApplyBrowserUpdate -and !$BuildOnly) {
    $extension = $extDir
    $version = ([IO.File]::ReadAllText((Join-Path $extension 'manifest.json')) | ConvertFrom-Json).version
    $hasKey = [bool]$extensionManifest.key
    $targets = @()
    $legacyTargets = @()
    foreach ($browser in @(Get-InstalledOfficeBrowsers)) {
        $extPage = if ($browser.brand -eq 'edge') { 'edge://extensions' } else { 'chrome://extensions' }
        $profiles = @(Get-BrowserProfileDirectories $browser.userData $ProfileDirectory)
        foreach ($prof in $profiles) {
            $targetCount = $targets.Count + $legacyTargets.Count
            if (Test-BrowserHasExtension $browser.userData $prof $ExtensionId $extension) {
                $targets += [pscustomobject]@{ brand=$browser.brand; exe=$browser.exe; userData=$browser.userData; profile=$prof; id=$ExtensionId }
            } elseif ($PreviousExtensionId -and $PreviousExtensionId -ne $ExtensionId -and (Test-BrowserHasExtension $browser.userData $prof $PreviousExtensionId $extension)) {
                $targets += [pscustomobject]@{ brand=$browser.brand; exe=$browser.exe; userData=$browser.userData; profile=$prof; id=$PreviousExtensionId }
            }
            # Independently check for any conflicting stale/duplicate unpacked ID pointing to the same folder
            # (e.g. leftover keyed gpdnoj... vs canonical path-derived kcggpj...) so users are warned loudly.
            $staleIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
            foreach ($cid in @(Get-ConflictingExtensionIds $browser.userData $prof $ExtensionId $extension)) {
                $null = $staleIds.Add($cid)
            }
            foreach ($staleId in @($legacyId, $keyedTransitionId)) {
                if ($staleId -ne $ExtensionId -and (Test-BrowserHasExtension $browser.userData $prof $staleId $extension)) {
                    $null = $staleIds.Add($staleId)
                }
            }
            foreach ($staleId in $staleIds) {
                $legacyTargets += [pscustomobject]@{ brand=$browser.brand; profile=$prof; stale_id=$staleId; extensions_url=$extPage }
            }
            if ($browser.brand -in 'chrome','edge' -and $targetCount -eq ($targets.Count + $legacyTargets.Count)) {
                Write-Output "First installation available for $($browser.brand) ($prof) at $extPage using $extension"
            }
        }
    }
    if ($legacyTargets.Count) {
        $pages = (@($legacyTargets | ForEach-Object { "$($_.brand) ($($_.profile), id=$($_.stale_id)): $($_.extensions_url)" }) -join '；')
        Write-Warning ("检测到同目录残留的冲突扩展登记（$pages）。请在浏览器扩展页移除旧/冲突卡片后重启一次浏览器，当前目录 ($extension) 将以固定路径 ID ($ExtensionId) 持久自动加载。")
        $migrationMeta = [ordered]@{
            migration_needed = $true
            reason = 'stale_duplicate_unpacked_id'
            target_version = $version
            target_extension_id = $ExtensionId
            stale_entries = @($legacyTargets)
            extension_path = $extension
        }
        Write-Output ($migrationMeta | ConvertTo-Json -Compress -Depth 4)
    }
    if (!$targets.Count) {
        if (!$legacyTargets.Count) { Write-Output 'No installed Chromium profile has an active copy of this unpacked extension.' }
        if ($RequireAck) { throw "No active profile acknowledged $version. Install the unpacked extension or resolve the reported registration first." }
        return
    }
    $acked = @()
    $receiptDirectory = Join-Path $office 'companion-receipts'
    foreach ($browser in $targets) {
        $instance = Confirm-CompanionBrowserUpdate $browser $version $receiptDirectory
        if ($instance) {
            $acked += "$($browser.brand):$($browser.profile)"
            Write-Output "Running $($browser.brand) ($($browser.profile)) companion and Gemini page acknowledged $version [$instance]"
        }
    }
    if ($acked.Count -eq $targets.Count -and !$legacyTargets.Count) { return }
    if ($RequireAck) { throw "Version $version was not acknowledged by all active browsers (targets=$($targets.brand -join ','), acked=$($acked -join ','), migration_needed=$($legacyTargets.Count -gt 0))." }
    Write-Output "Version $version is installed on disk. Awaiting running browser acknowledgement."
}
