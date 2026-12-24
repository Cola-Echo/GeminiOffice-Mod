$_sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
foreach ($_sysDir in @((Join-Path $_sysRoot 'System32'), $_sysRoot, (Join-Path $_sysRoot 'System32\Wbem'), (Join-Path $_sysRoot 'System32\WindowsPowerShell\v1.0'))) {
    if ((Test-Path -LiteralPath $_sysDir) -and (($env:PATH -split ';') -notcontains $_sysDir)) {
        $env:PATH = "$_sysDir;$env:PATH"
    }
}

function Get-GeminiOfficeProxy([string]$Directory) {
    $entry = [regex]::Escape((Join-Path $Directory 'node_modules\@srbhptl39\mcp-superassistant-proxy\dist\index.js'))
    $config = [regex]::Escape((Join-Path $Directory 'config.json'))
    $command = '^\s*(?:"[^"]+"|\S+)\s+"?' + $entry + '"?\s+--config\s+"?' + $config + '"?(?=\s|$)'
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match $command }
}

function Get-OfficeHostRegistrations {
    $hive=[Microsoft.Win32.Registry]::CurrentUser
    foreach($vendor in 'Google\Chrome','Microsoft\Edge','BraveSoftware\Brave-Browser','Vivaldi'){
        $key="Software\$vendor\NativeMessagingHosts\com.gemini_office.folders"
        $entry=$hive.OpenSubKey($key)
        try {
            [pscustomobject]@{vendor=$vendor;present=($null -ne $entry);value=$(if($entry){$entry.GetValue('')})}
        } finally {if($entry){$entry.Dispose()}}
    }
}
function Restore-OfficeHostRegistrations([string]$Directory, $Snapshot) {
    $manifest=Join-Path $Directory 'office\com.gemini_office.folders.json'
    $hive=[Microsoft.Win32.Registry]::CurrentUser
    foreach($saved in $Snapshot){
        if($saved.vendor -notin @('Google\Chrome','Microsoft\Edge','BraveSoftware\Brave-Browser','Vivaldi') -or
           ($saved.value -and $saved.value -ne $manifest)){throw 'Unexpected native-host release record.'}
        $key="Software\$($saved.vendor)\NativeMessagingHosts\com.gemini_office.folders"
        $entry=$hive.OpenSubKey($key,$true)
        if(!$entry){
            if(!$saved.present){continue}
            $entry=$hive.CreateSubKey($key)
        }
        $remove=$false
        try{
            $current=$entry.GetValue('')
            if($current -and $current -ne $manifest){throw 'Native host registration changed during release.'}
            if($saved.value){$entry.SetValue('',$saved.value)}
            else{
                if($current){$entry.DeleteValue('',$false)}
                $remove=!$saved.present -and $entry.ValueCount -eq 0 -and $entry.SubKeyCount -eq 0
            }
        }finally{$entry.Dispose()}
        if($remove){$hive.DeleteSubKey($key,$false)}
    }
}

function Get-StaleDeployedDaemons([string]$TargetRoot, [DateTime]$ReadyUtc) {
    $stale = @()
    $execScript = [regex]::Escape([IO.Path]::GetFullPath((Join-Path $TargetRoot 'cua-v2\executor-server.mjs')))
    $execPattern = '(?i)(?:^|[\s"])' + $execScript + '(?:["\s]|$)'
    $officePrefix = ([IO.Path]::GetFullPath((Join-Path $TargetRoot 'office')).TrimEnd('\','/') + '\')
    $expectedHost = $null
    $manifestPath = Join-Path $TargetRoot 'office\com.gemini_office.folders.json'
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        try {
            $rawHost = (Get-Content -Encoding UTF8 -Raw -LiteralPath $manifestPath | ConvertFrom-Json).path
            if ($rawHost) { $expectedHost = [IO.Path]::GetFullPath([string]$rawHost) }
        } catch {}
    }
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)) {
        if ($p.CommandLine -and $p.CreationDate -and ($p.CommandLine -match $execPattern) -and
            ($p.CreationDate.ToUniversalTime() -lt $ReadyUtc)) {
            $stale += $p
        }
    }
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name LIKE 'ProjectFolderHost%.exe'" -ErrorAction SilentlyContinue)) {
        if (!$p.ExecutablePath -or !$p.CommandLine -or !$p.CreationDate) { continue }
        $exeFull = [IO.Path]::GetFullPath([string]$p.ExecutablePath)
        if (!$exeFull.StartsWith($officePrefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
        if ($p.CommandLine -notmatch '(?i)(?:^|\s)--(?:executor-transport|work-pages-transport|cua-hud)(?:\s|$)') { continue }
        $wrongBinary = $expectedHost -and ($exeFull -ine $expectedHost)
        if ($wrongBinary -or ($p.CreationDate.ToUniversalTime() -lt $ReadyUtc)) {
            $stale += $p
        }
    }
    return $stale
}

function Stop-StaleDeployedExecutor(
    [string]$TargetRoot,
    [string]$ReleaseFile,
    [DateTime]$ReadyUtc,
    [string]$ClientRoot = '',
    [switch]$BestEffort
) {
    # Edge's already-running prior native host can respawn executor-server.mjs mid-copy
    # while files or ProjectFolderHost-*.exe are still updating. Re-drain after the target
    # files and manifest are finalized so startup boots only the expected build.
    $stopScript = Join-Path $TargetRoot 'stop.ps1'
    if (Test-Path -LiteralPath $stopScript -PathType Leaf) {
        if ($BestEffort) {
            try { & $stopScript } catch {}
        } else {
            & $stopScript
        }
    }
    $clientBase = if ($ClientRoot) { $ClientRoot } elseif ($PSScriptRoot) { $PSScriptRoot } else { $TargetRoot }
    $execClient = Join-Path $clientBase 'cua-v2\executor-client.mjs'
    if (!(Test-Path -LiteralPath $execClient -PathType Leaf)) {
        $execClient = Join-Path $TargetRoot 'cua-v2\executor-client.mjs'
    }
    $execServer = Join-Path $TargetRoot 'cua-v2\executor-server.mjs'
    if ((Test-Path -LiteralPath $execServer -PathType Leaf) -and (Test-Path -LiteralPath $execClient -PathType Leaf)) {
        $drainOk = $true
        try {
            if ($ReleaseFile -and (Test-Path -LiteralPath $ReleaseFile -PathType Leaf)) {
                & node $execClient --drain $TargetRoot $ReleaseFile
            } else {
                & node $execClient --drain $TargetRoot
            }
            if ($LASTEXITCODE) { $drainOk = $false }
        } catch {
            $drainOk = $false
        }
        if (!$drainOk -and !$BestEffort) {
            throw 'Mid-copy executor daemon could not finish draining before restart.'
        }
    }
    $remaining = @(Get-StaleDeployedDaemons $TargetRoot $ReadyUtc)
    if ($remaining.Count -gt 0) {
        Start-Sleep -Milliseconds 250
        if ((Test-Path -LiteralPath $execServer -PathType Leaf) -and (Test-Path -LiteralPath $execClient -PathType Leaf)) {
            try { & node $execClient --drain $TargetRoot } catch {}
        }
        $remaining = @(Get-StaleDeployedDaemons $TargetRoot $ReadyUtc)
        foreach ($proc in $remaining) {
            try {
                $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.ProcessId)" -ErrorAction SilentlyContinue
                if ($current -and $current.CreationDate -eq $proc.CreationDate) {
                    $tk = Start-Process -FilePath 'taskkill.exe' -ArgumentList @('/PID', [string]$proc.ProcessId, '/T', '/F') -WindowStyle Hidden -PassThru -Wait -ErrorAction SilentlyContinue
                    if (!$tk -or $tk.ExitCode -ne 0) {
                        $null = Invoke-CimMethod -InputObject $current -MethodName Terminate -Arguments @{Reason = [uint32]0} -ErrorAction SilentlyContinue
                    }
                }
            } catch {}
        }
        foreach ($proc in $remaining) {
            $handle = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
            if ($handle) {
                try { $null = $handle.WaitForExit(3000) } finally { $handle.Dispose() }
            }
        }
    }
}
