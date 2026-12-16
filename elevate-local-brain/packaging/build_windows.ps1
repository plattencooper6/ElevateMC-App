#Requires -Version 5.1
<#
.SYNOPSIS
    Build the Drafting Desk native Windows bundle, zip and both Inno Setup installers.
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1 -Version 2.0.0
#>
[CmdletBinding()]
param(
    [string]$Version = "2.0.0",
    [string]$ReleaseRepo = "example/workspace-app",
    [switch]$SkipTests,
    [switch]$SkipInstallers,
    [switch]$SkipOllama
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$Version = $Version.Trim()
if ($Version.StartsWith("v") -or $Version.StartsWith("V")) { $Version = $Version.Substring(1) }
$NumericVersion = ($Version -split "-")[0]
if (-not $NumericVersion) { throw "A version is required, for example 2.0.0" }

Write-Host "Building Drafting Desk $Version" -ForegroundColor Cyan

python -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Could not upgrade pip" }
python -m pip install -r requirements.txt pyinstaller
if ($LASTEXITCODE -ne 0) { throw "Could not install build dependencies" }
if (-not $SkipTests) {
    python -m pytest -q
    if ($LASTEXITCODE -ne 0) { throw "Tests failed" }
}

# Fail fast if the tracked bundled assets are missing from a fresh checkout
# (data/readiness_schema.json is tracked in Git; other data/ files are not).
if (-not (Test-Path "data\readiness_schema.json")) {
    throw "Missing data\readiness_schema.json - it must be tracked in Git and present for the Windows bundle"
}
foreach ($requiredStatic in @("index.html", "client.html", "client.js", "client.css")) {
    if (-not (Test-Path "app\static\$requiredStatic")) {
        throw "Missing app\static\$requiredStatic - it must be present for the Windows bundle"
    }
}
# First-run Local AI defaults to gemma3:1b in app\config.py (DEFAULT_SETTINGS /
# DEFAULT_MODEL = FAST_MODEL); the packaging scripts intentionally do not
# override that default.

Remove-Item -Recurse -Force build, dist -ErrorAction SilentlyContinue
python -m PyInstaller packaging\app.spec --noconfirm --clean
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed" }

if (-not (Test-Path "dist\DraftingDesk\DraftingDesk.exe")) {
    throw "PyInstaller did not produce dist\DraftingDesk\DraftingDesk.exe"
}
foreach ($requiredStatic in @("index.html", "client.html", "client.js", "client.css", "app.js", "styles.css")) {
    $staticAsset = Get-ChildItem "dist\DraftingDesk" -Recurse -Filter $requiredStatic -File |
        Where-Object { $_.FullName -match "app\\static" } | Select-Object -First 1
    if (-not $staticAsset) { throw "The bundle is missing app\static\$requiredStatic" }
}
$readinessSchema = Get-ChildItem "dist\DraftingDesk" -Recurse -Filter "readiness_schema.json" -File |
    Where-Object { $_.FullName -match "\\data\\" } | Select-Object -First 1
if (-not $readinessSchema) { throw "The bundle is missing data\readiness_schema.json" }
$runtimeDll = Get-ChildItem "dist\DraftingDesk" -Recurse -Filter "Python.Runtime.dll" -File | Select-Object -First 1
if (-not $runtimeDll) { throw "The bundle is missing pythonnet's Python.Runtime.dll" }
$webviewDll = Get-ChildItem "dist\DraftingDesk" -Recurse -Filter "WebView2Loader.dll" -File | Select-Object -First 1
if (-not $webviewDll) { throw "The bundle is missing the WebView2 loader" }
Compress-Archive -Path "dist\DraftingDesk\*" -DestinationPath "dist\DraftingDesk-Windows.zip" -Force
Write-Host "Built dist\DraftingDesk-Windows.zip" -ForegroundColor Green

if ($SkipInstallers) {
    Write-Host "Skipping installers (-SkipInstallers)" -ForegroundColor Yellow
    exit 0
}

$vendor = Join-Path $PSScriptRoot "vendor"
New-Item -ItemType Directory -Force -Path $vendor | Out-Null
$aiZip = Join-Path $vendor "ollama-windows-amd64.zip"
$aiEngine = Join-Path $vendor "ollama-engine"
$aiExe = Join-Path $aiEngine "ollama.exe"
if (-not $SkipOllama -and -not (Test-Path $aiExe)) {
    try {
        Write-Host "Downloading the optional portable Local AI engine for the offline installer..."
        Invoke-WebRequest -Uri "https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip" -OutFile $aiZip -UseBasicParsing
        if (Test-Path $aiEngine) { Remove-Item -Recurse -Force $aiEngine }
        Expand-Archive -Path $aiZip -DestinationPath $aiEngine -Force
        if (-not (Test-Path $aiExe)) {
            $found = Get-ChildItem -Path $aiEngine -Recurse -Filter "ollama.exe" -File | Select-Object -First 1
            if (-not $found) { throw "ollama.exe was not found in the downloaded portable engine" }
            Get-ChildItem -Path $found.Directory.FullName -Force |
                Move-Item -Destination $aiEngine -Force
        }
    } catch {
        Write-Warning "Could not prepare the portable Local AI engine; the offline installer will still work and the app can install Local AI from Settings."
        if (Test-Path $aiEngine) { Remove-Item -Recurse -Force $aiEngine }
    }
}

$iscc = $null
$command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($command) { $iscc = $command.Source }
if (-not $iscc) {
    foreach ($candidate in @(
        (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 7\ISCC.exe"),
        (Join-Path $env:ProgramFiles "Inno Setup 7\ISCC.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
        (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
    )) {
        if ($candidate -and (Test-Path $candidate)) { $iscc = $candidate; break }
    }
}
if (-not $iscc) {
    throw "Inno Setup 6.5+ was not found. Install it with: choco install innosetup -y"
}

$outputDir = Join-Path $Root "dist"
& $iscc "/DAppVersion=$NumericVersion" "/DReleaseTag=$Version" "/DOutputDir=$outputDir" "/DReleaseRepo=$ReleaseRepo" (Join-Path $PSScriptRoot "installer_web.iss")
if ($LASTEXITCODE -ne 0) { throw "Web installer build failed" }

$offlineArgs = @("/DAppVersion=$NumericVersion", "/DOutputDir=$outputDir")
if (Test-Path $aiExe) { $offlineArgs += "/DBundledAI" }
& $iscc @offlineArgs (Join-Path $PSScriptRoot "installer_offline.iss")
if ($LASTEXITCODE -ne 0) { throw "Offline installer build failed" }

Write-Host "Built:" -ForegroundColor Green
Get-ChildItem dist -Filter "DraftingDesk*" | ForEach-Object { Write-Host "  $($_.FullName)" }
