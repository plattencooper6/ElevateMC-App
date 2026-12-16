; Elevate MC thin web installer (Inno Setup 6.5+ for the [Files] download flag).
; Downloads the app bundle and, when selected, the official portable headless
; Ollama bundle. No Ollama installer or desktop window is ever launched.
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef ReleaseRepo
  #define ReleaseRepo "plattencooper6/ElevateMC-App"
#endif
#ifndef ReleaseTag
  #define ReleaseTag "2.0.0"
#endif
#define AiUrl "https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip"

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
Name: "installai"; Description: "Set up Local AI Engine"; GroupDescription: "Local AI:"

[Files]
; The app zip is downloaded at the Ready step, then extracted as part of the
; normal installation step so extraction errors terminate Setup cleanly.
; The zip holds the whole PyInstaller bundle, including app\static\client.html/.js/.css
; and data\readiness_schema.json. First-run Local AI defaults to gemma3:1b
; (app\config.py); not overridden here.
Source: "{tmp}\ElevateMC-Windows.zip"; DestDir: "{app}"; Flags: external extractarchive recursesubdirs createallsubdirs ignoreversion
; The optional portable engine is downloaded and extracted by Setup itself,
; behind the normal install progress bar, with no helper process or console.
; ExternalSize is an estimate because the URL always points at the latest release.
Source: "{#AiUrl}"; DestName: "ollama-windows-amd64.zip"; DestDir: "{localappdata}\Elevate MC\engine"; \
  ExternalSize: 1_700_000_000; \
  Flags: external download extractarchive recursesubdirs createallsubdirs ignoreversion; Tasks: installai

[Icons]
Name: "{autoprograms}\Elevate MC"; Filename: "{app}\ElevateMC.exe"
Name: "{autodesktop}\Elevate MC"; Filename: "{app}\ElevateMC.exe"; Tasks: desktopicon

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
Type: filesandordirs; Name: "{localappdata}\Elevate MC\engine"

[Run]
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
    DownloadPage.Show;
    try
      try
        DownloadPage.Download;
      except
        if not DownloadPage.AbortedByUser then
          MsgBox('Elevate MC could not download everything it needs. Check your internet connection and try again.',
            mbError, MB_OK);
        Result := False;
      end;
    finally
      DownloadPage.Hide;
    end;
  end;
end;
