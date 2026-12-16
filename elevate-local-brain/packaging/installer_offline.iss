; Drafting Desk offline installer (Inno Setup 6.5+).
; Embeds dist\DraftingDesk\ and, when the build script has prepared it, the official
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
AppName=Drafting Desk
AppVersion={#AppVersion}
AppVerName=Drafting Desk {#AppVersion}
AppPublisher=Drafting Desk
DefaultDirName={localappdata}\Programs\Drafting Desk
DefaultGroupName=Drafting Desk
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir={#OutputDir}
OutputBaseFilename=DraftingDesk-Setup
SetupIconFile=..\assets\brand.ico
UninstallDisplayIcon={app}\DraftingDesk.exe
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
VersionInfoDescription=Drafting Desk Workspace Setup
VersionInfoProductName=Drafting Desk

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
#ifdef BundledAI
Name: "installai"; Description: "Set up Local AI Engine"; GroupDescription: "Local AI:"
#endif

[Files]
; The whole PyInstaller bundle is copied recursively, including
; app\static\client.html/.js/.css and data\readiness_schema.json.
; First-run Local AI defaults to gemma3:1b (app\config.py); not overridden here.
Source: "..\dist\DraftingDesk\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef BundledAI
Source: "vendor\ollama-engine\*"; DestDir: "{localappdata}\Drafting Desk\engine"; Flags: ignoreversion recursesubdirs createallsubdirs; Tasks: installai
#endif

[Icons]
Name: "{autoprograms}\Drafting Desk"; Filename: "{app}\DraftingDesk.exe"
Name: "{autodesktop}\Drafting Desk"; Filename: "{app}\DraftingDesk.exe"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
Type: filesandordirs; Name: "{localappdata}\Drafting Desk\engine"

[Run]
Filename: "{app}\DraftingDesk.exe"; Description: "Launch Drafting Desk"; Flags: nowait postinstall skipifsilent
