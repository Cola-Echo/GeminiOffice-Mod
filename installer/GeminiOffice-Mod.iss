; Optional Inno Setup 6 script for GeminiOffice-Mod
; Usage: ISCC.exe installer\GeminiOffice-Mod.iss (after staging clean files via build-exe.ps1 -StageOnly)

[Setup]
AppName=Gemini 本地办公 Mod
AppVersion=1.1.0
DefaultDirName={localappdata}\GeminiOffice-Mod
DefaultGroupName=Gemini 本地办公 Mod
OutputDir=..\dist
OutputBaseFilename=GeminiOffice-Mod-InnoSetup
Compression=lzma2/fast
SolidCompression=yes
PrivilegesRequired=lowest

[Files]
Source: "..\dist\stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autodesktop}\Gemini 本地办公 Mod"; Filename: "{app}\GeminiOffice.exe"; WorkingDir: "{app}"

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install-project-host.ps1"" -ForceRebind"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\start.ps1"" -NoBrowser"; WorkingDir: "{app}"; Flags: runhidden nowait postinstall skipifsilent; Description: "立即启动 Gemini 本地办公服务"
