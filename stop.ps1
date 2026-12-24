$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-process.ps1')

# Close only this installation's proxy. EOF on the MCP pipes lets the guards
# release their own drivers. Applications launched by a user can outlive them.
$service = [regex]::Escape((Join-Path $PSScriptRoot 'service.ps1'))
foreach ($proxy in @(Get-GeminiOfficeProxy $PSScriptRoot)) {
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($proxy.ParentProcessId)"
    $wrapper = $null
    if ($parent -and $parent.Name -eq 'powershell.exe' -and $parent.CommandLine -match ('-File\s+"?' + $service + '"?\s*$')) {
        $wrapper = Get-Process -Id $parent.ProcessId -ErrorAction SilentlyContinue
    }
    try {
        $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($proxy.ProcessId)"
        if ($current -and $current.CreationDate -eq $proxy.CreationDate) {
            # service.ps1 forwards this exit code to Task Scheduler. An intended
            # stop should not trigger its automatic crash-restart setting.
            $result = Invoke-CimMethod -InputObject $current -MethodName Terminate -Arguments @{Reason = [uint32]0}
            if ($result.ReturnValue -ne 0) { throw "Could not stop the Gemini Office proxy (code $($result.ReturnValue))." }
        }
        if ($wrapper -and -not $wrapper.WaitForExit(10000)) { throw 'The Gemini Office service is still stopping.' }
    } finally {
        if ($wrapper) { $wrapper.Dispose() }
    }
}

# Gracefully drain any live CUA executor and dedicated work-pages browser owner
# belonging to this installation (never spawns a new one if already absent).
$drainClient = Join-Path $PSScriptRoot 'cua-v2\executor-client.mjs'
$hostManifest = Join-Path $PSScriptRoot 'office\com.gemini_office.folders.json'
if ((Test-Path -LiteralPath $drainClient) -and (Test-Path -LiteralPath $hostManifest)) {
    $bundledNode = Join-Path $PSScriptRoot 'tools\node\node.exe'
    $nodeBin = if (Test-Path -LiteralPath $bundledNode -PathType Leaf) {
        $bundledNode
    } else {
        $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($cmd) { $cmd.Source } else { $null }
    }
    if ($nodeBin) {
        $prevErrorAction = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $drainOutput = & $nodeBin $drainClient --drain $PSScriptRoot 2>&1
            $drainExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevErrorAction
        }
        if ($drainExit -ne 0) {
            $detail = (@($drainOutput | ForEach-Object { $_.ToString() }) -join ' ').Trim()
            if ($detail) {
                throw "Could not drain the Gemini Office executor (exit code $drainExit): $detail"
            }
            throw "Could not drain the Gemini Office executor (exit code $drainExit)."
        }
    }
}
Write-Output 'Gemini Office stopped.'
