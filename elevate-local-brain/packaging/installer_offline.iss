; Elevate MC offline installer (Inno Setup 6.5+).
; Embeds dist\ElevateMC\ and, when the build script has prepared it, the official
; portable headless Ollama engine. No Ollama installer or desktop window is used.
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
; build_windows.ps1 defines BundledAI when vendor\ollama-engine\ollama.exe is present.

[Setup]
AppId={{B2E6D7A4-1F0C-4A88-9B6D-3E9A6F2A7C41}
AppName=Elevate MC
AppVersion={#AppVersion}
AppVerName=Elevate MC {#AppVersion}
AppPublisher=Elevate MC
DefaultDirName={localappdata}\Programs\Elevate MC
DefaultGroupName=Elevate MC
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir={#OutputDir}
OutputBaseFilename=ElevateMC-Setup
SetupIconFile=..\assets\elevate.ico
UninstallDisplayIcon={app}\ElevateMC.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no
AllowNoIcons=yes
DisableWelcomePage=no
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Elevate MC Workspace Setup
VersionInfoProductName=Elevate MC

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
#ifdef BundledAI
Name: "installai"; Description: "Set up Local AI Engine"; GroupDescription: "Local AI:"
#endif

[Files]
; The whole PyInstaller bundle is copied recursively, including
; app\static\client.html/.js/.css and data\readiness_schema.json.
; First-run Local AI defaults to gemma3:1b (app\config.py); not overridden here.
Source: "..\dist\ElevateMC\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef BundledAI
Source: "vendor\ollama-engine\*"; DestDir: "{localappdata}\Elevate MC\engine"; Flags: ignoreversion recursesubdirs createallsubdirs; Tasks: installai
#endif

[Icons]
Name: "{autoprograms}\Elevate MC"; Filename: "{app}\ElevateMC.exe"
Name: "{autodesktop}\Elevate MC"; Filename: "{app}\ElevateMC.exe"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
Type: filesandordirs; Name: "{localappdata}\Elevate MC\engine"

[Run]
Filename: "{app}\ElevateMC.exe"; Description: "Launch Elevate MC"; Flags: nowait postinstall skipifsilent
