$script:OfficeLaunchRoot = $PSScriptRoot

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
        $manifest = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
        if ($manifest.key) { $keyBase64 = [string]$manifest.key }
    }
    if ($keyBase64) {
        $bytes = [Convert]::FromBase64String($keyBase64)
    } else {
        # Match Chromium crx_file::id_util::GenerateIdForPath on Windows (UTF-16LE canonical path).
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

function Get-OfficeBrowserExtensionIds([string]$UserDataDir, [string]$ProfileDir, [string]$ExtensionDir) {
    $found = @()
    if (!$UserDataDir -or !$ExtensionDir) { return $found }
    $normExt = $ExtensionDir.TrimEnd('\','/')
    $profilePath = Join-Path $UserDataDir $ProfileDir
    foreach ($fileName in 'Secure Preferences','Preferences') {
        $file = Join-Path $profilePath $fileName
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        try {
            $fs = [IO.FileStream]::new($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
            try {
                $sr = [IO.StreamReader]::new($fs, [Text.Encoding]::UTF8, $true)
                try {
                    $rawText = $sr.ReadToEnd()
                } finally { $sr.Dispose() }
            } finally { $fs.Dispose() }
            $settings = ($rawText | ConvertFrom-Json).extensions.settings
            if (!$settings) { continue }
            foreach ($prop in $settings.PSObject.Properties) {
                $entry = $prop.Value
                if (!$entry -or !$entry.path) { continue }
                if ([string]$entry.path -and $entry.path.TrimEnd('\','/') -ieq $normExt -and !@($entry.disable_reasons | Where-Object { $_ }).Count) {
                    if ($prop.Name -notin $found) { $found += $prop.Name }
                }
            }
        } catch {}
    }
    return $found
}

function Test-OfficeBrowserHasExtension([string]$UserDataDir, [string]$ProfileDir, [string]$ExtensionDir, [string[]]$Ids = @()) {
    $activeIds = @(Get-OfficeBrowserExtensionIds $UserDataDir $ProfileDir $ExtensionDir)
    if (!$activeIds.Count) { return $false }
    if (!$Ids -or !$Ids.Count) { return $true }
    foreach ($id in $Ids) {
        if ($id -in $activeIds) { return $true }
    }
    return $false
}

function Get-PreferredOfficeBrowserOrder([string]$RuntimeRoot = $script:OfficeLaunchRoot) {
    $order = @()
    # 1. Detect Windows default HTTPS browser via UserChoice ProgId.
    try {
        $progId = [string](Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -ErrorAction SilentlyContinue).ProgId
        if ($progId) {
            if ($progId -match '^Chrome') { $order += 'chrome' }
            elseif ($progId -match '^MSEdge') { $order += 'edge' }
            elseif ($progId -match '^Brave') { $order += 'brave' }
            elseif ($progId -match '^Vivaldi') { $order += 'vivaldi' }
        }
    } catch {}
    # 2. Detect most recently active companion-receipts / companion-loaded brand.
    if ($RuntimeRoot) {
        try {
            $receiptDir = Join-Path $RuntimeRoot 'office\companion-receipts'
            $latestFile = $null
            if (Test-Path -LiteralPath $receiptDir -PathType Container) {
                $latestFile = Get-ChildItem -LiteralPath $receiptDir -Filter '*-page.json' -File -ErrorAction SilentlyContinue |
                    Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
                if (!$latestFile) {
                    $latestFile = Get-ChildItem -LiteralPath $receiptDir -Filter '*-loaded.json' -File -ErrorAction SilentlyContinue |
                        Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
                }
            }
            if (!$latestFile) {
                $fallbackReceipt = Join-Path $RuntimeRoot 'office\companion-loaded.json'
                if (Test-Path -LiteralPath $fallbackReceipt -PathType Leaf) {
                    $latestFile = Get-Item -LiteralPath $fallbackReceipt
                }
            }
            if ($latestFile) {
                $fs = [IO.FileStream]::new($latestFile.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
                try {
                    $sr = [IO.StreamReader]::new($fs, [Text.Encoding]::UTF8, $true)
                    try { $raw = $sr.ReadToEnd() } finally { $sr.Dispose() }
                } finally { $fs.Dispose() }
                $brand = [string](($raw | ConvertFrom-Json).browser_brand)
                if ($brand) {
                    $norm = $brand.Trim().ToLowerInvariant()
                    if ($norm -eq 'msedge') { $norm = 'edge' }
                    if ($norm -in @('chrome','edge','brave','vivaldi') -and $norm -notin $order) {
                        $order += $norm
                    }
                }
            }
        } catch {}
    }
    foreach ($brand in @('chrome','edge','brave','vivaldi')) {
        if ($brand -notin $order) { $order += $brand }
    }
    return $order
}

function Get-OfficeBrowserProfileDirectory([string]$BrowserExe, [string]$RequestedProfile = '') {
    if ($RequestedProfile -and $RequestedProfile -ne 'auto' -and $RequestedProfile -match '^(Default|Profile [0-9]+)$') {
        return $RequestedProfile
    }
    $userData = $null
    if ($BrowserExe) {
        $installed = @(Get-InstalledOfficeBrowsers)
        $hit = $installed | Where-Object { $_.exe -ieq $BrowserExe } | Select-Object -First 1
        if ($hit) { $userData = $hit.userData }
        if (!$userData) {
            $leaf = [IO.Path]::GetFileName($BrowserExe).ToLowerInvariant()
            if ($leaf -eq 'chrome.exe') { $userData = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data' }
            elseif ($leaf -eq 'msedge.exe') { $userData = Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data' }
            elseif ($leaf -eq 'brave.exe') { $userData = Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\User Data' }
            elseif ($leaf -eq 'vivaldi.exe') { $userData = Join-Path $env:LOCALAPPDATA 'Vivaldi\User Data' }
        }
    }
    if ($userData) {
        $localState = Join-Path $userData 'Local State'
        if (Test-Path -LiteralPath $localState -PathType Leaf) {
            try {
                $fs = [IO.FileStream]::new($localState, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
                try {
                    $sr = [IO.StreamReader]::new($fs, [Text.Encoding]::UTF8, $true)
                    try { $raw = $sr.ReadToEnd() } finally { $sr.Dispose() }
                } finally { $fs.Dispose() }
                $lastUsed = [string](($raw | ConvertFrom-Json).profile.last_used)
                if ($lastUsed -and $lastUsed -match '^(Default|Profile [0-9]+)$' -and (Test-Path -LiteralPath (Join-Path $userData $lastUsed) -PathType Container)) {
                    return $lastUsed
                }
            } catch {}
        }
    }
    return 'Default'
}

function Get-OfficeBrowser([string]$Browser = 'auto', [string]$RuntimeRoot = $script:OfficeLaunchRoot, [string]$ProfileDirectory = '') {
    $installed = @(Get-InstalledOfficeBrowsers)
    if ($Browser -in 'auto','pwa') {
        $brandOrder = @(Get-PreferredOfficeBrowserOrder $RuntimeRoot)
        $extDir = if ($RuntimeRoot) { Join-Path $RuntimeRoot 'auto-insert' } else { $null }
        if ($extDir -and (Test-Path -LiteralPath $extDir -PathType Container)) {
            $expectedId = $null
            try { $expectedId = Get-OfficeExtensionId $extDir } catch {}
            $ordered = $brandOrder | ForEach-Object {
                $brand = $_
                $installed | Where-Object { $_.brand -eq $brand } | Select-Object -First 1
            } | Where-Object { $_ }
            # Pass 1: exact derived extension ID active in the profile.
            if ($expectedId) {
                foreach ($b in $ordered) {
                    $prof = Get-OfficeBrowserProfileDirectory $b.exe $ProfileDirectory
                    if (Test-OfficeBrowserHasExtension $b.userData $prof $extDir @($expectedId)) {
                        return $b.exe
                    }
                    if ($prof -ne 'Default' -and !$ProfileDirectory -and (Test-OfficeBrowserHasExtension $b.userData 'Default' $extDir @($expectedId))) {
                        return $b.exe
                    }
                }
            }
            # Pass 2: any active unpacked registration pointing to this auto-insert folder.
            foreach ($b in $ordered) {
                $prof = Get-OfficeBrowserProfileDirectory $b.exe $ProfileDirectory
                if (Test-OfficeBrowserHasExtension $b.userData $prof $extDir) {
                    return $b.exe
                }
                if ($prof -ne 'Default' -and !$ProfileDirectory -and (Test-OfficeBrowserHasExtension $b.userData 'Default' $extDir)) {
                    return $b.exe
                }
            }
        }
        $choices = $brandOrder
    } else {
        $choices = @($Browser.ToLowerInvariant())
    }
    foreach ($name in $choices) {
        $hit = $installed | Where-Object { $_.brand -eq $name } | Select-Object -First 1
        if ($hit) { return $hit.exe }
    }
    throw "Could not locate the requested Chromium browser ($Browser)."
}

function Get-OfficeShortcutIcon([string]$FallbackExe) {
    # Prefer Google Gemini's unversioned launcher stub so auto-updates (app-x.y.z) never leave a white paper icon.
    $geminiStub = Join-Path $env:LOCALAPPDATA 'Google\Gemini\Gemini.exe'
    if (Test-Path -LiteralPath $geminiStub -PathType Leaf) {
        return "$geminiStub,0"
    }
    return "$FallbackExe,0"
}

function Repair-OfficeDesktopShortcuts([string]$RuntimeRoot = $script:OfficeLaunchRoot, [string]$Directory = [Environment]::GetFolderPath('DesktopDirectory')) {
    $repaired = @()
    if (!(Test-Path -LiteralPath $Directory -PathType Container)) { return $repaired }
    $fallbackExe = $null
    try { $fallbackExe = Get-OfficeBrowser 'auto' $RuntimeRoot } catch {}
    $desiredIcon = if ($fallbackExe) { Get-OfficeShortcutIcon $fallbackExe } else { Get-OfficeShortcutIcon (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') }
    $shell = New-Object -ComObject WScript.Shell
    $startMarker = if ($RuntimeRoot) { (Join-Path $RuntimeRoot 'start.ps1') } else { 'GeminiOffice\start.ps1' }
    foreach ($file in @(Get-ChildItem -LiteralPath $Directory -Filter '*.lnk' -File -ErrorAction SilentlyContinue)) {
        try {
            $lnk = $shell.CreateShortcut($file.FullName)
            $argsText = [string]$lnk.Arguments
            $isOffice = ($argsText -and ($argsText.IndexOf($startMarker, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $argsText -match 'GeminiOffice\\start\.ps1' -or
                $argsText -match '--app=https://gemini\.google\.com'))
            if (!$isOffice) { continue }
            $rawIcon = [string]$lnk.IconLocation
            $iconFile = ($rawIcon -split ',', 2)[0].Trim().Trim('"')
            $iconMissing = (!$iconFile) -or !(Test-Path -LiteralPath $iconFile -PathType Leaf)
            $isVersionedGemini = $iconFile -match '\\Google\\Gemini\\app-[^\\]+\\Gemini\.exe$'
            if ($iconMissing -or $isVersionedGemini) {
                $lnk.IconLocation = $desiredIcon
                $lnk.Save()
                $repaired += [pscustomobject]@{
                    path = $file.FullName
                    old_icon = $rawIcon
                    new_icon = $desiredIcon
                }
            }
        } catch {}
    }
    return $repaired
}
