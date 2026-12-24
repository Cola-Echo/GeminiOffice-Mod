param(
    [ValidateRange(0,120)][int]$Minutes = 0,
    [ValidateSet('autonomous','supervised','full','background','readonly')][string]$Mode,
    [switch]$RepairPolicy,
    [string]$RuntimeRoot = (Join-Path $env:LOCALAPPDATA 'GeminiOffice')
)
$ErrorActionPreference = 'Stop'
$directory = $RuntimeRoot
if (!(Test-Path -LiteralPath (Join-Path $directory 'guard-server.mjs') -PathType Leaf)) {throw 'Gemini Office is not installed.'}

function Write-AtomicFile([string]$Path, [string]$Content, [Text.Encoding]$Encoding) {
    $temp = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temp, $Content, $Encoding)
        $maxAttempts = 6
        for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
            try {
                if ([IO.File]::Exists($Path)) {
                    [IO.File]::Replace($temp, $Path, [NullString]::Value)
                } else {
                    [IO.File]::Move($temp, $Path)
                }
                break
            } catch [IO.IOException], [UnauthorizedAccessException] {
                if ($attempt -ge $maxAttempts) { throw }
                Start-Sleep -Milliseconds (20 * $attempt)
            }
        }
    } finally {
        if ([IO.File]::Exists($temp)) {
            try { [IO.File]::Delete($temp) } catch {}
        }
    }
}

function Read-TextShared([string]$Path, [Text.Encoding]$Encoding) {
    $sharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    for ($attempt = 1; $attempt -le 6; $attempt++) {
        $reader = $null
        try {
            $fs = [IO.File]::Open($Path, 'Open', 'Read', $sharing)
            $reader = [IO.StreamReader]::new($fs, $Encoding, $true)
            $text = $reader.ReadToEnd()
            if ($null -eq $text) { return '' }
            return $text.TrimStart([char]0xFEFF)
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -ge 6) { throw }
            Start-Sleep -Milliseconds (20 * $attempt)
        } finally {
            if ($reader) { $reader.Dispose() }
        }
    }
    return ''
}

function Get-DefaultPolicyOverrides([string]$V2Mode) {
    if ($V2Mode -eq 'autonomous') {
        return [ordered]@{
            confirm_destructive      = $false
            confirm_finance          = $false
            confirm_program_exec     = $true
            allow_protected_read     = $false
            allow_protected_write    = $false
            taint_downgrade          = $true
            require_pre_submit_check = $false
            allow_ext_mcp_sensitive  = $false
        }
    }
    return [ordered]@{
        confirm_destructive      = $true
        confirm_finance          = $true
        confirm_program_exec     = $true
        allow_protected_read     = $false
        allow_protected_write    = $false
        taint_downgrade          = $true
        require_pre_submit_check = $true
        allow_ext_mcp_sensitive  = $false
    }
}

function Read-EffectivePolicyV2([string]$Dir, [Text.Encoding]$Encoding) {
    $policyFile = Join-Path $Dir 'runtime-policy.json'
    $modeFile = Join-Path $Dir 'desktop-access.txt'

    $legacyAccess = 'background'
    $legacyKnown = $false
    if (Test-Path -LiteralPath $modeFile -PathType Leaf) {
        $rawLegacy = (Read-TextShared $modeFile $Encoding).Trim()
        if ($rawLegacy -eq 'trusted') { $legacyAccess = 'full'; $legacyKnown = $true }
        elseif ($rawLegacy -in @('autonomous','full','background','readonly')) { $legacyAccess = $rawLegacy; $legacyKnown = $true }
        else { $legacyAccess = 'readonly'; $legacyKnown = $false }
    }

    $v2Mode = if ($legacyAccess -eq 'autonomous') { 'autonomous' } elseif ($legacyAccess -eq 'readonly') { 'readonly' } else { 'supervised' }
    $initialMode = $v2Mode
    $corrupt = $false
    $ackAt = $null
    $lanList = @()
    $lanLocked = $null
    $toolViewMode = 'tier1'
    $overrides = Get-DefaultPolicyOverrides $v2Mode
    $updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    $updatedBy = 'migration'
    $effectiveAccess = $legacyAccess

    if (Test-Path -LiteralPath $policyFile -PathType Leaf) {
        try {
            $rawJson = Read-TextShared $policyFile $Encoding
            if ([string]::IsNullOrWhiteSpace($rawJson)) { throw 'empty runtime-policy.json' }
            $parsed = $rawJson | ConvertFrom-Json -ErrorAction Stop
            if ($null -eq $parsed -or $parsed -is [string] -or $parsed -is [array] -or $parsed -is [ValueType]) {
                throw 'runtime-policy.json root is not an object'
            }
            $props = @($parsed.PSObject.Properties.Name)
            if ($parsed.lan_allowlist_locked -is [bool]) { $lanLocked = $parsed.lan_allowlist_locked }
            if ($props -contains 'lan_allowlist' -and $null -ne $parsed.lan_allowlist) {
                $lanList = @($parsed.lan_allowlist | Where-Object { $_ -is [string] -and $_.Trim() } | ForEach-Object { $_.Trim() })
            }
            if ($props -contains 'tool_view_mode' -and $parsed.tool_view_mode -is [string] -and $parsed.tool_view_mode.Trim()) {
                $toolViewMode = $parsed.tool_view_mode.Trim()
            }
            if ($props -contains 'autonomous_acknowledged_at' -and $parsed.autonomous_acknowledged_at -is [string] -and $parsed.autonomous_acknowledged_at.Trim()) {
                $ackAt = $parsed.autonomous_acknowledged_at.Trim()
            }
            if ($props -contains 'updated_at' -and $parsed.updated_at -is [string] -and $parsed.updated_at.Trim()) {
                $updatedAt = $parsed.updated_at.Trim()
            }
            if ($props -contains 'updated_by' -and $parsed.updated_by -is [string] -and $parsed.updated_by.Trim()) {
                $updatedBy = $parsed.updated_by.Trim()
            }

            $schemaVer = 0
            if ($props -contains 'schema_version' -and $null -ne $parsed.schema_version) {
                $schemaVer = [int]$parsed.schema_version
            }
            $rawPolicyMode = if ($props -contains 'mode' -and $null -ne $parsed.mode) { ([string]$parsed.mode).Trim() } else { '' }

            if ($schemaVer -ge 2) {
                switch ($rawPolicyMode) {
                    'autonomous' {
                        $v2Mode = 'autonomous'
                        $effectiveAccess = 'autonomous'
                    }
                    'supervised' {
                        $v2Mode = 'supervised'
                        $effectiveAccess = if ($legacyKnown -and $legacyAccess -eq 'background') { 'background' } else { 'full' }
                    }
                    'full' {
                        $v2Mode = 'supervised'
                        $effectiveAccess = 'full'
                    }
                    'background' {
                        $v2Mode = 'supervised'
                        $effectiveAccess = 'background'
                    }
                    'readonly' {
                        $v2Mode = 'readonly'
                        $effectiveAccess = 'readonly'
                    }
                    'read_only_validation' {
                        $v2Mode = 'readonly'
                        $effectiveAccess = 'readonly'
                    }
                    default {
                        throw "invalid policy v2 mode: $rawPolicyMode"
                    }
                }
            } else {
                # v1 migration: merge with desktop-access.txt when mode is normal/standard/missing
                switch ($rawPolicyMode) {
                    'readonly' { $v2Mode = 'readonly'; $effectiveAccess = 'readonly' }
                    'read_only_validation' { $v2Mode = 'readonly'; $effectiveAccess = 'readonly' }
                    'autonomous' { $v2Mode = 'autonomous'; $effectiveAccess = 'autonomous' }
                    'unrestricted' { $v2Mode = if ($legacyAccess -eq 'autonomous') { 'autonomous' } else { 'supervised' }; $effectiveAccess = $legacyAccess }
                    'full' { $v2Mode = 'supervised'; $effectiveAccess = 'full' }
                    'trusted' { $v2Mode = 'supervised'; $effectiveAccess = 'full' }
                    'supervised' { $v2Mode = 'supervised'; $effectiveAccess = 'full' }
                    'background' { $v2Mode = 'supervised'; $effectiveAccess = 'background' }
                    'parallel' { $v2Mode = 'supervised'; $effectiveAccess = 'background' }
                    'handoff' { $v2Mode = 'supervised'; $effectiveAccess = 'background' }
                    '' {
                        # Inherit from desktop-access.txt
                        $v2Mode = if ($legacyAccess -eq 'autonomous') { 'autonomous' } elseif ($legacyAccess -eq 'readonly') { 'readonly' } else { 'supervised' }
                        $effectiveAccess = $legacyAccess
                    }
                    'normal' {
                        $v2Mode = if ($legacyAccess -eq 'autonomous') { 'autonomous' } elseif ($legacyAccess -eq 'readonly') { 'readonly' } else { 'supervised' }
                        $effectiveAccess = $legacyAccess
                    }
                    'standard' {
                        $v2Mode = if ($legacyAccess -eq 'autonomous') { 'autonomous' } elseif ($legacyAccess -eq 'readonly') { 'readonly' } else { 'supervised' }
                        $effectiveAccess = $legacyAccess
                    }
                    default {
                        throw "invalid legacy policy mode: $rawPolicyMode"
                    }
                }
                if ($legacyAccess -eq 'readonly' -or ($rawPolicyMode -eq 'autonomous' -and $legacyKnown)) {
                    $v2Mode = $initialMode
                    $effectiveAccess = $legacyAccess
                } elseif ($legacyKnown -and $legacyAccess -eq 'background' -and $effectiveAccess -eq 'full') {
                    $effectiveAccess = 'background'
                }
                $updatedBy = 'migration'
            }
            $overrides = Get-DefaultPolicyOverrides $v2Mode
            if ($v2Mode -ne 'readonly' -and $null -ne $parsed.overrides) {
                foreach ($key in 'confirm_destructive','confirm_finance','require_pre_submit_check') {
                    $item = $parsed.overrides.PSObject.Properties[$key]
                    if ($item -and $item.Value -is [bool]) { $overrides[$key] = $item.Value }
                }
            }
        } catch {
            $corrupt = $true
            $v2Mode = 'readonly'
            $effectiveAccess = 'readonly'
            $overrides = Get-DefaultPolicyOverrides 'readonly'
        }
    }

    return [pscustomobject]@{
        v2_mode                    = $v2Mode
        access_mode                = $effectiveAccess
        legacy_access              = $legacyAccess
        legacy_known               = $legacyKnown
        policy_corrupt             = $corrupt
        autonomous_acknowledged_at = $ackAt
        overrides                  = $overrides
        lan_allowlist              = @($lanList)
        lan_allowlist_locked       = $lanLocked
        tool_view_mode             = $toolViewMode
        updated_at                 = $updatedAt
        updated_by                 = $updatedBy
    }
}

function Enter-DesktopHandoffMutex {
    $gate = New-Object System.Threading.Mutex($false, 'Local\GeminiOffice-DesktopHandoff')
    try {
        if (!$gate.WaitOne(4000)) { throw 'Timed out waiting for desktop policy update lock.' }
    } catch [System.Threading.AbandonedMutexException] {
        # WaitOne granted ownership after the previous writer exited.
    } catch {
        $gate.Dispose()
        throw
    }
    return $gate
}

function Write-RuntimePolicyV2 {
    param(
        [Parameter(Mandatory)][string]$Dir,
        [Parameter(Mandatory)][string]$TargetMode,
        [Parameter(Mandatory)][Text.Encoding]$Encoding,
        [int]$HandoffMinutes = 0,
        [string]$UpdatedBy = 'cli'
    )
    $policyFile = Join-Path $Dir 'runtime-policy.json'
    $modeFile = Join-Path $Dir 'desktop-access.txt'
    $handoffFile = Join-Path $Dir 'desktop-handoff.txt'

    $v2Mode = 'supervised'
    $mirrorAccess = 'full'
    switch ($TargetMode) {
        'autonomous' { $v2Mode = 'autonomous'; $mirrorAccess = 'autonomous' }
        'supervised' { $v2Mode = 'supervised'; $mirrorAccess = 'full' }
        'full'       { $v2Mode = 'supervised'; $mirrorAccess = 'full' }
        'background' { $v2Mode = 'supervised'; $mirrorAccess = 'background' }
        'readonly'   { $v2Mode = 'readonly';   $mirrorAccess = 'readonly' }
        default      { throw "Unsupported mode: $TargetMode" }
    }

    $gate = Enter-DesktopHandoffMutex
    try {
        $prev = Read-EffectivePolicyV2 $Dir $Encoding
        $nowIso = [DateTimeOffset]::UtcNow.ToString('o')
        $ackAt = if ($v2Mode -eq 'autonomous') {
            if ($prev.autonomous_acknowledged_at) { $prev.autonomous_acknowledged_at } else { $nowIso }
        } else {
            $prev.autonomous_acknowledged_at
        }
        $policyObj = [ordered]@{
            schema_version             = 2
            mode                       = $v2Mode
            updated_at                 = $nowIso
            updated_by                 = $UpdatedBy
            autonomous_acknowledged_at = $ackAt
            overrides                  = $(if ($prev.v2_mode -eq $v2Mode) { $prev.overrides } else { Get-DefaultPolicyOverrides $v2Mode })
            lan_allowlist              = [string[]]@($prev.lan_allowlist)
            tool_view_mode             = $(if ($prev.tool_view_mode) { $prev.tool_view_mode } else { 'tier1' })
        }
        if ($null -ne $prev.lan_allowlist_locked) { $policyObj['lan_allowlist_locked'] = $prev.lan_allowlist_locked }
        $policyJson = ($policyObj | ConvertTo-Json -Depth 6)
        Write-AtomicFile $policyFile $policyJson $Encoding
        Write-AtomicFile $modeFile $mirrorAccess $Encoding

        $untilMs = if ($mirrorAccess -eq 'background' -and $HandoffMinutes -gt 0) {
            [string][DateTimeOffset]::Now.AddMinutes($HandoffMinutes).ToUnixTimeMilliseconds()
        } else {
            '0'
        }
        Write-AtomicFile $handoffFile $untilMs ([Text.Encoding]::ASCII)
        return [pscustomobject]@{
            v2_mode      = $v2Mode
            access_mode  = $mirrorAccess
            policy_v2    = $policyObj
        }
    } finally {
        try { $gate.ReleaseMutex() } finally { $gate.Dispose() }
    }
}

$utf8NoBom = [Text.UTF8Encoding]::new($false)
$handoffFile = Join-Path $directory 'desktop-handoff.txt'

if ($PSBoundParameters.ContainsKey('Mode')) {
    $written = Write-RuntimePolicyV2 -Dir $directory -TargetMode $Mode -Encoding $utf8NoBom -HandoffMinutes $Minutes -UpdatedBy 'cli'
    switch ($Mode) {
        'autonomous' { Write-Output 'Desktop access mode set to autonomous (policy v2=autonomous, mirror=autonomous; 高风险命令仍需授权).' }
        'supervised' { Write-Output 'Desktop access mode set to supervised (policy v2=supervised, mirror=full; 监督确认模式).' }
        'full'       { Write-Output 'Desktop access mode set to full (policy v2=supervised, mirror=full; 监督确认模式).' }
        'background' {
            if ($Minutes -gt 0) {
                $until = [DateTimeOffset]::Now.AddMinutes($Minutes)
                Write-Output "Desktop access mode set to background (policy v2=supervised) with foreground handoff until $($until.ToString('HH:mm:ss'))."
            } else {
                Write-Output 'Desktop access mode set to background (policy v2=supervised, mirror=background; 后台办公).'
            }
        }
        'readonly'   { Write-Output 'Desktop access mode set to readonly (policy v2=readonly, mirror=readonly; 只读核验).' }
    }
    return
}

if ($RepairPolicy) {
    $existing = Read-EffectivePolicyV2 $directory $utf8NoBom
    $targetRepair = $existing.access_mode
    $repaired = Write-RuntimePolicyV2 -Dir $directory -TargetMode $targetRepair -Encoding $utf8NoBom -HandoffMinutes 0 -UpdatedBy 'cli'
    Write-Output "Repaired runtime-policy.json v2 (mode=$($repaired.v2_mode), access_mode=$($repaired.access_mode))."
    return
}

$gate = Enter-DesktopHandoffMutex
try {
    $state = Read-EffectivePolicyV2 $directory $utf8NoBom
    $until = [DateTimeOffset]::Now.AddMinutes($Minutes)
    Write-AtomicFile $handoffFile ([string]$until.ToUnixTimeMilliseconds()) ([Text.Encoding]::ASCII)
} finally {
    try { $gate.ReleaseMutex() } finally { $gate.Dispose() }
}
$currentMode = $state.access_mode

if ($state.policy_corrupt) {
    Write-Warning 'runtime-policy.json is corrupt; failing closed to readonly. Run desktop-mode.ps1 -RepairPolicy or -Mode <mode> to repair.'
}

if ($Minutes) {
    Write-Output "Gemini Office may use the foreground desktop until $($until.ToString('HH:mm:ss')) (access_mode=$currentMode, policy_mode=$($state.v2_mode)). Run with -Minutes 0 to stop new foreground calls."
} elseif ($state.v2_mode -eq 'autonomous') {
    Write-Output 'Autonomous desktop mode is active (policy_mode=autonomous, access_mode=autonomous). Pass -Mode supervised or -Mode readonly to restrict.'
} elseif ($currentMode -eq 'full') {
    Write-Output 'Supervised desktop mode is active (policy_mode=supervised, access_mode=full). Pass -Mode autonomous or -Mode readonly to change.'
} elseif ($state.v2_mode -eq 'readonly') {
    Write-Output 'Read-only desktop mode is active (policy_mode=readonly, access_mode=readonly).'
} else {
    Write-Output "Parallel work is active (policy_mode=$($state.v2_mode), access_mode=$currentMode). New foreground desktop calls require a handoff."
}
