param(
    [ValidateSet('auto','chrome','edge','brave','vivaldi')][string]$Browser='auto',
    [string]$Directory=[Environment]::GetFolderPath('DesktopDirectory'),
    [ValidatePattern('^(Default|Profile [0-9]+)$')][string]$ProfileDirectory='Default',
    [switch]$RepairExisting
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'browser-launch.ps1')
$dirPath=(Resolve-Path -LiteralPath $Directory).Path
if ($RepairExisting) {
    $repaired=@(Repair-OfficeDesktopShortcuts $PSScriptRoot $dirPath)
    if ($repaired.Count) {
        foreach ($item in $repaired) {
            Write-Output ("Repaired shortcut icon: $($item.path) -> $($item.new_icon)")
        }
    } else {
        Write-Output 'All Gemini Office desktop shortcut icons are already valid.'
    }
    return
}
$exe=Get-OfficeBrowser $Browser $PSScriptRoot $ProfileDirectory
$icon=Get-OfficeShortcutIcon $exe
$path=Join-Path $dirPath 'Gemini 本地办公.lnk'
$shell=New-Object -ComObject WScript.Shell
$shortcut=$shell.CreateShortcut($path)
$profileArg=if($ProfileDirectory -match '\s'){"--profile-directory=`"$ProfileDirectory`""}else{"--profile-directory=$ProfileDirectory"}
$argsWanted="$profileArg --app=https://gemini.google.com/app?hl=zh-CN"
if (Test-Path -LiteralPath $path) {
    if ($shortcut.TargetPath -eq $exe -and $shortcut.Arguments -eq $argsWanted -and $shortcut.IconLocation -eq $icon) {Write-Output $path;return}
    $backup=$path+'.'+[guid]::NewGuid().ToString('N')+'.bak'
    Copy-Item -LiteralPath $path -Destination $backup
    if ((Get-FileHash -LiteralPath $path).Hash -ne (Get-FileHash -LiteralPath $backup).Hash) {throw 'Shortcut backup mismatch.'}
}
$shortcut.TargetPath=$exe
$shortcut.Arguments=$argsWanted
$shortcut.Description='Gemini 本地办公'
$shortcut.IconLocation=$icon
$shortcut.Save()
Write-Output $path
