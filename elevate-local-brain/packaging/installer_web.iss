; Elevate MC thin web installer (Inno Setup 6.3+).
; Downloads the signed release bundle without opening a terminal, then extracts
; it into a per-user install folder. Local AI (Ollama) is an optional task.
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef ReleaseRepo
  #define ReleaseRepo "elevate-mc/elevate-local-brain"
#endif
#ifndef ReleaseTag
  #define ReleaseTag "2.0.0"
#endif
#define OllamaUrl "https://ollama.com/download/OllamaSetup.exe"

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
OutputBaseFilename=ElevateMC-WebSetup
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
ArchiveExtraction=full
DisableWelcomePage=no
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Elevate MC Workspace Setup
VersionInfoProductName=Elevate MC

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "installollama"; Description: "Install Local AI (Ollama) for private on-device answers"; GroupDescription: "Local AI:"; Flags: unchecked

[Files]
; The zip is downloaded during the Ready step, then extracted as part of the
; normal installation step so extraction errors terminate Setup cleanly.
Source: "{tmp}\ElevateMC-Windows.zip"; DestDir: "{app}"; Flags: external extractarchive recursesubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Elevate MC"; Filename: "{app}\ElevateMC.exe"
Name: "{autodesktop}\Elevate MC"; Filename: "{app}\ElevateMC.exe"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Run]
Filename: "{tmp}\OllamaSetup.exe"; Parameters: "/VERYSILENT /NORESTART"; Tasks: installollama; Flags: runhidden waituntilterminated postinstall; StatusMsg: "Installing Local AI..."
Filename: "{app}\ElevateMC.exe"; Description: "Launch Elevate MC"; Flags: nowait postinstall skipifsilent

[Code]
var
  DownloadPage: TDownloadWizardPage;

procedure InitializeWizard;
begin
  DownloadPage := CreateDownloadPage(
    'Downloading Elevate MC',
    'Setup will download the Elevate MC application. This needs an internet connection.',
    nil);
  DownloadPage.ShowBaseNameInsteadOfUrl := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = wpReady then
  begin
    DownloadPage.Clear;
    DownloadPage.Add('https://github.com/{#ReleaseRepo}/releases/download/v{#ReleaseTag}/ElevateMC-Windows.zip',
      'ElevateMC-Windows.zip', '');
    if WizardIsTaskSelected('installollama') then
      DownloadPage.Add('{#OllamaUrl}', 'OllamaSetup.exe', '');
    DownloadPage.Show;
    try
      try
        DownloadPage.Download;
      except
        if not DownloadPage.AbortedByUser then
          MsgBox('Elevate MC could not be downloaded. Check your internet connection and try again.',
            mbError, MB_OK);
        Result := False;
      end;
    finally
      DownloadPage.Hide;
    end;
  end;
end;
