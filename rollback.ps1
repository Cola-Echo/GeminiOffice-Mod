param(
    [Parameter(Mandatory=$true)][string]$Backup,
    [string]$RuntimeRoot=(Join-Path $env:LOCALAPPDATA 'GeminiOffice'),
    [switch]$Staged,
    [switch]$NoBrowserUpdate,
    [switch]$MultiHop
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath $RuntimeRoot).Path.TrimEnd('\')
. (Join-Path $PSScriptRoot 'service-process.ps1')
$browserLauncher=Join-Path $PSScriptRoot 'browser-launch.ps1'
if (!(Test-Path -LiteralPath $browserLauncher -PathType Leaf)) { $browserLauncher=Join-Path $root 'browser-launch.ps1' }
if (Test-Path -LiteralPath $browserLauncher -PathType Leaf) { . $browserLauncher }
else {
    function Get-InstalledOfficeBrowsers {
        $specs=@(
            @{brand='chrome';  exe='chrome.exe';  rel='Google\Chrome\Application\chrome.exe';          userData='Google\Chrome\User Data'},
            @{brand='edge';    exe='msedge.exe';  rel='Microsoft\Edge\Application\msedge.exe';         userData='Microsoft\Edge\User Data'},
            @{brand='brave';   exe='brave.exe';   rel='BraveSoftware\Brave-Browser\Application\brave.exe'; userData='BraveSoftware\Brave-Browser\User Data'},
            @{brand='vivaldi'; exe='vivaldi.exe'; rel='Vivaldi\Application\vivaldi.exe';               userData='Vivaldi\User Data'}
        )
        $roots=@($env:ProgramFiles,[Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),$env:LOCALAPPDATA) | Where-Object { $_ }
        foreach ($spec in $specs) {
            $found=$null
            foreach ($r in $roots) {
                $cand=Join-Path $r $spec.rel
                if (Test-Path -LiteralPath $cand -PathType Leaf) { $found=$cand; break }
            }
            if (!$found) {
                foreach ($hive in 'HKCU:','HKLM:') {
                    $regPath="$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$($spec.exe)"
                    if (Test-Path -LiteralPath $regPath) {
                        $val=(Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue).'(default)'
                        if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) { $found=$val; break }
                    }
                }
            }
            if ($found) {
                [pscustomobject]@{brand=$spec.brand; exe=$found; userData=(Join-Path $env:LOCALAPPDATA $spec.userData)}
            }
        }
    }
}
function Get-RollbackExtensionId([string]$ManifestPath,[string]$ExtensionDir) {
    $m=Get-Content -LiteralPath $ManifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
    $norm=$ExtensionDir.TrimEnd('\','/')
    if ($norm.Length -ge 2 -and $norm[1] -eq ':') { $norm=$norm.Substring(0,1).ToUpperInvariant()+$norm.Substring(1) }
    $bytes=if ($m.key) { [Convert]::FromBase64String([string]$m.key) } else { [Text.Encoding]::Unicode.GetBytes($norm) }
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $hash=$sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    return (-join @(foreach ($b in $hash[0..15]) { [char](97 + ($b -shr 4)); [char](97 + ($b -band 15)) }))
}
function Read-JsonShared([string]$Path) {
    $reader=$null
    try {
        $sharing=[IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
        $reader=[IO.StreamReader]::new([IO.File]::Open($Path,'Open','Read',$sharing))
        return ($reader.ReadToEnd() | ConvertFrom-Json)
    } catch {
        return $null
    } finally {
        if ($reader) { $reader.Dispose() }
    }
}
function Test-RollbackBrowserExtension([string]$UserDataDir,[string]$ProfileDir,[string]$Id,[string]$ExtPath) {
    $normExt=$ExtPath.TrimEnd('\','/')
    foreach ($fileName in 'Secure Preferences','Preferences') {
        $file=Join-Path (Join-Path $UserDataDir $ProfileDir) $fileName
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        try {
            $parsed=Read-JsonShared $file
            $entry=$parsed.extensions.settings.$Id
            if ($entry -and $entry.path -and $entry.path.TrimEnd('\','/') -ieq $normExt -and !@($entry.disable_reasons | Where-Object { $_ }).Count) { return $true }
        } catch {}
    }
    return $false
}
if($Staged -and ((Split-Path $root -Parent) -ne (Join-Path $env:LOCALAPPDATA 'GeminiOffice-CUA-QA') -or
    (Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Staged rollback needs a private QA installation.'}
$backupRoot=(Resolve-Path -LiteralPath (Join-Path $root 'backups')).Path.TrimEnd('\')
if ([IO.Path]::GetFileName($Backup) -ne $Backup -or $Backup -notmatch '^(pre|reverse)-[\w.-]+$') {throw 'Use a release folder name from this installation.'}
$chosen=(Resolve-Path -LiteralPath (Join-Path $backupRoot $Backup)).Path
if ((Split-Path -Parent $chosen) -ne $backupRoot -or (Get-Item -LiteralPath $chosen).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Invalid release location.'}
function Package-Path([string]$base,[string]$rel) {
    $rel=$rel.Replace('/','\')
    if ($rel -match '[:*?"<>|]' -or $rel -match '(^|\\)\.\.?(\\|$)' -or [IO.Path]::IsPathRooted($rel)) {throw "Invalid package path $rel"}
    $allow=$rel -match '^(auto-insert\\(?:[\w.-]+\\)*[\w.-]+\.(js|mjs|json|css|html|txt)|office\\(?:[\w.-]+\\)*[\w.-]+\.(mjs|py|cs)|cua-v2\\(?:[\w.-]+\\)*[\w.-]+\.(mjs|js|json|py)|cua-v2\\browser-deps\\package(-lock)?\.json|patches\\[\w.-]+\.patch)$' -or
            $rel -in @('package.json','gateway-sessions.mjs','install-office-tools.ps1','guard-server.mjs','runtime-audit.mjs','window-worker.py','policy.mjs','tool-catalog.mjs','image-wire.mjs','result-view.mjs','windows-bridge.mjs','windows-control.toml','windows-tools.json','apply-gateway-patches.mjs','scoped-screenshot.py','find-app.py','launch-window.py','install-runtime.ps1','service-process.ps1','install-project-host.ps1','desktop-mode.ps1','start.ps1','stop.ps1','rollback.ps1','browser-launch.ps1','create-pwa-shortcut.ps1')
    $allow=$allow -or $rel -in @('office\vendor\xlrd-2.0.2-py2.py3-none-any.whl','office\vendor\analysis-wheels.txt')
    $forbidden=$rel -eq 'auto-insert\release-switch.json' -or
               $rel -eq 'auto-insert\verify.mjs' -or
               $rel -match '(^|\\)(qa|__pycache__|node_modules)(\\|$)' -or
               $rel -match '(^|\\)\.[^\\]+\\' -or
               $rel -match '(^|\\)(test_|verify-|measure-)[^\\]+$' -or
               $rel -match '\.(pyc|bak|tmp)$' -or
               ($rel -like 'cua-v2\browser-deps\*' -and $rel -notin @('cua-v2\browser-deps\package.json','cua-v2\browser-deps\package-lock.json')) -or
               ($rel -like 'office\vendor\*' -and $rel -notin @('office\vendor\xlrd-2.0.2-py2.py3-none-any.whl','office\vendor\analysis-wheels.txt'))
    if (!$allow -or $forbidden) {throw "Not a release program file: $rel"}
    $target=[IO.Path]::GetFullPath((Join-Path $base $rel))
    if (!$target.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase)) {throw 'Program path left its installation.'}
    for ($p=$target;$p -ne $base;$p=(Split-Path -Parent $p)) {
        if ((Test-Path -LiteralPath $p) -and ((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw "Program path is redirected: $rel"}
    }
    return $target
}
function Copy-Checked([string]$from,[string]$to) {
    $null=New-Item -ItemType Directory -Force -Path (Split-Path $to)
    Copy-Item -LiteralPath $from -Destination $to -Force
    if ((Get-FileHash -LiteralPath $from).Hash -ne (Get-FileHash -LiteralPath $to).Hash) {throw "Restore verification failed: $to"}
}
function Write-AtomicUtf8File([string]$Path,[string]$Content) {
    $dir=Split-Path -Parent $Path
    if ($dir -and !(Test-Path -LiteralPath $dir -PathType Container)) {
        $null=New-Item -ItemType Directory -Force -Path $dir
    }
    $temp="$Path.$([guid]::NewGuid().ToString('N')).tmp"
    $utf8NoBom=[Text.UTF8Encoding]::new($false)
    try {
        [IO.File]::WriteAllText($temp,$Content,$utf8NoBom)
        for ($attempt=0; $attempt -lt 6; $attempt++) {
            try {
                if ([IO.File]::Exists($Path)) {
                    [IO.File]::Replace($temp,$Path,[NullString]::Value)
                } else {
                    [IO.File]::Move($temp,$Path)
                }
                return
            } catch [IO.IOException],[UnauthorizedAccessException] {
                if ($attempt -eq 5) { throw }
                Start-Sleep -Milliseconds (30 * ($attempt + 1))
            }
        }
    } finally {
        if ([IO.File]::Exists($temp)) {
            try { [IO.File]::Delete($temp) } catch {}
        }
    }
}
function Normalize-HostSnapshot($Snapshot) {
    $out=@()
    foreach ($item in @($Snapshot)) {
        if ($null -eq $item) { continue }
        $v=if ($item.present -and $item.value -is [string] -and $item.value) { $item.value } else { $null }
        $out+=[pscustomobject]@{vendor=[string]$item.vendor; present=[bool]$item.present; value=$v}
    }
    return ,$out
}
$lock=[IO.File]::Open((Join-Path $root 'deploy.lock'),'OpenOrCreate','ReadWrite','None')
try {
    $record=Get-Content -LiteralPath (Join-Path $chosen 'release.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    $manifest='auto-insert\manifest.json'
    $current=(Get-Content -LiteralPath (Package-Path $root $manifest) -Encoding UTF8 -Raw | ConvertFrom-Json).version
    if ((!$MultiHop -and $record.new_version -ne $current) -or !$record.old_version -or $record.guarded_existing_gateway) {throw 'Choose the immediately preceding version with the same proxy format (or pass -MultiHop for older backups).'}
    $files=@($record.files | Where-Object {$_} | Select-Object -Unique)
    $sameVersion=($record.old_version -eq $current)
    $hasExtChange=@($files | Where-Object {$_ -like 'auto-insert\*'}).Count -gt 0
    if ($sameVersion) {
        if ($hasExtChange) {throw 'A same-version backup cannot switch extension files.'}
        $disk=$current
    } else {
        $disk=(Get-Content -LiteralPath (Package-Path $chosen $manifest) -Encoding UTF8 -Raw | ConvertFrom-Json).version
        if ($disk -ne $record.old_version) {throw 'The backup manifest does not match its release.'}
        if ($manifest -notin $files) {throw 'This backup is not a complete version switch.'}
    }
    $extDir=Join-Path $root 'auto-insert'
    $currentId=Get-RollbackExtensionId (Package-Path $root $manifest) $extDir
    $diskId=if ($sameVersion) {$currentId} else {Get-RollbackExtensionId (Package-Path $chosen $manifest) $extDir}
    $added=@($record.added_files | Where-Object {$_})
    $after=$record.after_hashes
    $before=$record.before_hashes
    $reverseName='reverse-'+$current+'-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')
    $reverse=(New-Item -ItemType Directory -Path (Join-Path $backupRoot $reverseName)).FullName
    $absent=@()
    $reverseBefore=@{}
    $reverseAfter=@{}
    foreach($rel in $files) {
        $live=Package-Path $root $rel
        $prior=Package-Path $chosen $rel
        if($rel -notin $added -and !(Test-Path -LiteralPath $prior -PathType Leaf)) {throw "Missing backup of $rel"}
        if($rel -notin $added) {
            $reverseAfter[$rel]=(Get-FileHash -LiteralPath $prior).Hash
            if($before -and $before.$rel -ne $reverseAfter[$rel]) {throw "Backup program no longer matches its release: $rel"}
        }
        if(Test-Path -LiteralPath $live -PathType Leaf) {
            $reverseBefore[$rel]=(Get-FileHash -LiteralPath $live).Hash
            if(!$MultiHop -and $after -and $after.$rel -ne $reverseBefore[$rel]) {throw "Installed program changed after the release: $rel"}
            Copy-Checked $live (Package-Path $reverse $rel)
        } else {
            if(!$MultiHop -and $after -and $after.$rel) {throw "Installed program missing: $rel"}
            $absent+=$rel
        }
    }
    $outgoingHosts=if(!$Staged){Normalize-HostSnapshot (Get-OfficeHostRegistrations)}
    $reverseReleaseJson = @{old_version=$current;new_version=$disk;files=$files;added_files=$absent;retired_files=$added;before_hashes=$reverseBefore;after_hashes=$reverseAfter;host_registrations=$outgoingHosts;guarded_existing_gateway=$false} | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText((Join-Path $reverse 'release.json'), $reverseReleaseJson, [Text.UTF8Encoding]::new($false))
    $updater='auto-insert\apply-update.js'
    $updaterLive=Package-Path $root $updater
    $updaterCopy=Join-Path $reverse 'reload-helper.js'
    Copy-Checked $updaterLive $updaterCopy
    $ticket=Join-Path $root 'auto-insert\release-switch.json'
    if(Test-Path -LiteralPath $ticket){throw 'A version switch ticket already exists.'}
    function Restore-Set([string]$base,[string[]]$missing) {
        foreach($rel in $files) {
            $target=Package-Path $root $rel
            if($rel -in $missing) {if(Test-Path -LiteralPath $target -PathType Leaf) {Remove-Item -LiteralPath $target}}
            else {Copy-Checked (Package-Path $base $rel) $target}
        }
    }
    function Start-Version([string]$wanted,[string]$outgoing,[string]$wantedId,[string]$outgoingId,[string]$drainRelease=$null,[switch]$bestEffortCleanup) {
        & (Join-Path $root 'install-office-tools.ps1') -RuntimeRoot $root
        & (Join-Path $root 'install-project-host.ps1') -RuntimeRoot $root -BuildOnly:$Staged
        $rollbackReadyUtc=[DateTime]::UtcNow
        Start-Sleep -Milliseconds 50
        Stop-StaleDeployedExecutor $root $drainRelease $rollbackReadyUtc $PSScriptRoot -BestEffort:$bestEffortCleanup
        if($Staged){
            & node (Join-Path $PSScriptRoot 'cua-v2/qa/release-health.mjs') $root
            if($LASTEXITCODE){throw 'Staged executor failed its health check.'}
            return
        }
        & (Join-Path $root 'start.ps1') -NoBrowser
        if ($wanted -eq $outgoing -or $NoBrowserUpdate) { return }
        $switch=@{from=$outgoing;to=$wanted;expires_ms=[DateTimeOffset]::UtcNow.AddSeconds(95).ToUnixTimeMilliseconds()} | ConvertTo-Json
        Write-AtomicUtf8File $ticket $switch
        $hostManifestPath=Join-Path $root 'office\com.gemini_office.folders.json'
        $savedHostJson=$null
        if ($outgoingId -and $outgoingId -ne $wantedId -and (Test-Path -LiteralPath $hostManifestPath -PathType Leaf)) {
            $savedHostJson=[IO.File]::ReadAllText($hostManifestPath,[Text.UTF8Encoding]::new($false))
            $hostObj=$savedHostJson | ConvertFrom-Json
            $outOrigin="chrome-extension://$outgoingId/"
            if ($hostObj.allowed_origins -notcontains $outOrigin) {
                $hostObj.allowed_origins=@($hostObj.allowed_origins)+$outOrigin
                Write-AtomicUtf8File $hostManifestPath ($hostObj | ConvertTo-Json -Depth 6)
            } else { $savedHostJson=$null }
        }
        try {
            $candidateIds=@($outgoingId,$wantedId) | Where-Object { $_ } | Select-Object -Unique
            $targets=@()
            foreach ($browser in @(Get-InstalledOfficeBrowsers)) {
                $profiles=@('Default')
                if (Test-Path -LiteralPath $browser.userData -PathType Container) {
                    foreach ($d in @(Get-ChildItem -LiteralPath $browser.userData -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'Default' -or $_.Name -match '^Profile [0-9]+$' })) {
                        if ($d.Name -notin $profiles) { $profiles+=$d.Name }
                    }
                }
                foreach ($prof in $profiles) {
                    foreach ($cid in $candidateIds) {
                        if (Test-RollbackBrowserExtension $browser.userData $prof $cid $extDir) {
                            $targets+=[pscustomobject]@{brand=$browser.brand; exe=$browser.exe; profile=$prof; id=$cid}
                            break
                        }
                    }
                }
            }
            $ackPath=Join-Path $root 'office\companion-loaded.json'
            $acked=@()
            foreach ($browser in $targets) {
                $since=[DateTime]::UtcNow
                Start-Process -FilePath $browser.exe -ArgumentList @("--profile-directory=`"$($browser.profile)`"","chrome-extension://$($browser.id)/apply-update.html?work=1") -WindowStyle Hidden
                for ($i=0; $i -lt 34; $i++) {
                    if (Test-Path -LiteralPath $ackPath -PathType Leaf) {
                        $ack=Read-JsonShared $ackPath
                        if ($ack) {
                            try {
                                $ackTime=if ($ack.utc -is [DateTime]) {$ack.utc.ToUniversalTime()} else {[DateTimeOffset]::Parse([string]$ack.utc).UtcDateTime}
                                if ($ack.version -eq $wanted -and $ackTime -ge $since.AddSeconds(-1)) {
                                    $acked+="$($browser.brand):$($browser.profile)"; break
                                }
                            } catch {}
                        }
                    }
                    Start-Sleep -Milliseconds 350
                }
            }
            if ($targets.Count -and $acked.Count -lt $targets.Count) {
                if ($outgoingId -and $wantedId -and $outgoingId -ne $wantedId) {
                    Write-Warning "Cross-ID rollback ($outgoingId -> $wantedId) restored on disk; restart browser to load $wanted."
                } else {
                    throw "Running browser did not acknowledge $wanted (targets=$($targets.brand -join ','), acked=$($acked -join ','))"
                }
            }
        } finally {
            if ($savedHostJson) {
                Write-AtomicUtf8File $hostManifestPath $savedHostJson
            }
        }
    }
    & (Join-Path $root 'stop.ps1')
    try {
        & node (Join-Path $PSScriptRoot 'cua-v2\executor-client.mjs') --drain $root (Join-Path $chosen 'release.json')
        if($LASTEXITCODE){throw 'Could not drain the current executor.'}
        Restore-Set $chosen $added
        # Use the release-aware loader for the one browser handover, then restore
        # the exact updater that belongs to the selected historical version.
        Copy-Checked $updaterCopy $updaterLive
        Start-Version $disk $current $diskId $currentId (Join-Path $chosen 'release.json')
        if(!$Staged -and $null -ne $record.host_registrations){Restore-OfficeHostRegistrations $root (Normalize-HostSnapshot $record.host_registrations)}
        if($updater -in $files) {Copy-Checked (Package-Path $chosen $updater) $updaterLive}
    } catch {
        $failure=$_
        try { & (Join-Path $root 'stop.ps1') } catch {}
        $drainClient=Join-Path $PSScriptRoot 'cua-v2\executor-client.mjs'
        if(!(Test-Path -LiteralPath $drainClient -PathType Leaf)){$drainClient=Join-Path $root 'cua-v2\executor-client.mjs'}
        if((Test-Path -LiteralPath $drainClient -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $root 'cua-v2\executor-server.mjs') -PathType Leaf)){
            try { & node $drainClient --drain $root } catch {}
        }
        Restore-Set $reverse $absent
        Start-Version $current $disk $currentId $diskId $null -bestEffortCleanup
        if(!$Staged -and $outgoingHosts){Restore-OfficeHostRegistrations $root (Normalize-HostSnapshot $outgoingHosts)}
        throw $failure
    } finally {if(Test-Path -LiteralPath $ticket -PathType Leaf){Remove-Item -LiteralPath $ticket}}
    Write-Output "Restored $disk. Previous program files preserved in $reverse"
} finally {$lock.Dispose()}
