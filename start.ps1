param(
    [switch]$NoBrowser,
    [ValidateSet('auto','chrome','edge','pwa')][string]$Browser='auto',
    [switch]$LegacyProxy,
    [ValidatePattern('^(|Default|Profile [0-9]+)$')][string]$ProfileDirectory=''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-process.ps1')

$bundledNode = Join-Path $PSScriptRoot 'tools\node\node.exe'
$nodeExe = if (Test-Path -LiteralPath $bundledNode -PathType Leaf) { $bundledNode } else { 'node' }
& $nodeExe (Join-Path $PSScriptRoot 'cua-v2/executor-client.mjs') --health
if ($LASTEXITCODE) { throw 'Native office executor did not become ready.' }
# Legacy SuperAssistant compatibility gateway (:3006) is opt-in via -LegacyProxy.
# Keeping it off by default avoids idle proxy/bridge processes in Native mode.
if ($LegacyProxy) {
    $serviceFile = Join-Path $PSScriptRoot 'service.ps1'
    $task = Get-ScheduledTask -TaskName 'GeminiOffice.LocalMCP' -ErrorAction SilentlyContinue
    $hasTask = $null -ne $task -and @($task.Actions | Where-Object { $_.Arguments -and $_.Arguments.IndexOf($serviceFile,[StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0
    if (!$hasTask) { throw 'This installation has no registered compatibility gateway.' }
    if (@(Get-GeminiOfficeProxy $PSScriptRoot).Count -eq 0) {
        if (Get-NetTCPConnection -State Listen -LocalPort 3006 -ErrorAction SilentlyContinue) {throw 'Port 3006 is occupied.'}
        Start-ScheduledTask -InputObject $task
    }
    $ready = $false
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:3006/healthz' -TimeoutSec 2
            if ($response.StatusCode -eq 200) {$ready=$true;break}
        } catch {Start-Sleep -Milliseconds 500}
    }
    if (!$ready) {throw 'Compatibility gateway did not answer its health check.'}
}
if (-not $NoBrowser) {
    . (Join-Path $PSScriptRoot 'browser-launch.ps1')
    $url = 'https://gemini.google.com/app?hl=zh-CN'
    $target = if ($Browser -eq 'pwa') { "--app=$url" } else { $url }
    $browserExe = Get-OfficeBrowser $Browser $PSScriptRoot $ProfileDirectory
    $resolvedProfile = Get-OfficeBrowserProfileDirectory $browserExe $ProfileDirectory
    $profileArg = if ($resolvedProfile -match '\s') { "--profile-directory=`"$resolvedProfile`"" } else { "--profile-directory=$resolvedProfile" }
    Start-Process -FilePath $browserExe -ArgumentList $profileArg,$target
}
Write-Output 'Gemini Office native executor ready.'
