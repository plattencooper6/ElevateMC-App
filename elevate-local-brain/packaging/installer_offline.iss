; Elevate MC offline installer (Inno Setup 6.3+).
; Embeds dist\ElevateMC\ and, when downloaded by build_windows.ps1, a silent
; Ollama installer for a complete offline Local AI setup.
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
; build_windows.ps1 defines BundledOllama when vendor\OllamaSetup.exe is present.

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
#ifdef BundledOllama
Name: "installollama"; Description: "Install Local AI (Ollama) for private on-device answers"; GroupDescription: "Local AI:"; Flags: unchecked
#endif

[Files]
Source: "..\dist\ElevateMC\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef BundledOllama
Source: "vendor\OllamaSetup.exe"; DestDir: "{app}\vendor"; Flags: ignoreversion
#endif

[Icons]
Name: "{autoprograms}\Elevate MC"; Filename: "{app}\ElevateMC.exe"
Name: "{autodesktop}\Elevate MC"; Filename: "{app}\ElevateMC.exe"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Run]
#ifdef BundledOllama
Filename: "{app}\vendor\OllamaSetup.exe"; Parameters: "/VERYSILENT /NORESTART"; Tasks: installollama; Flags: runhidden waituntilterminated; StatusMsg: "Installing Local AI..."
#endif
Filename: "{app}\ElevateMC.exe"; Description: "Launch Elevate MC"; Flags: nowait postinstall skipifsilent
