#Requires -Version 5.1
<#
.SYNOPSIS
    Build the Elevate MC native Windows bundle, zip and both Inno Setup installers.
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1 -Version 2.0.0
#>
[CmdletBinding()]
param(
    [string]$Version = "2.0.0",
    [string]$ReleaseRepo = "elevate-mc/elevate-local-brain",
    [switch]$SkipTests,
    [switch]$SkipInstallers,
    [switch]$SkipOllama
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$Version = $Version.Trim()
if ($Version.StartsWith("v") -or $Version.StartsWith("V")) { $Version = $Version.Substring(1) }
$NumericVersion = ($Version -split "-")[0]
if (-not $NumericVersion) { throw "A version is required, for example 2.0.0" }

Write-Host "Building Elevate MC $Version" -ForegroundColor Cyan

python -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "Could not upgrade pip" }
python -m pip install -r requirements.txt pyinstaller
if ($LASTEXITCODE -ne 0) { throw "Could not install build dependencies" }
if (-not $SkipTests) {
    python -m pytest -q
    if ($LASTEXITCODE -ne 0) { throw "Tests failed" }
}

Remove-Item -Recurse -Force build, dist -ErrorAction SilentlyContinue
python -m PyInstaller packaging\elevate.spec --noconfirm --clean
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed" }

if (-not (Test-Path "dist\ElevateMC\ElevateMC.exe")) {
    throw "PyInstaller did not produce dist\ElevateMC\ElevateMC.exe"
}
$staticIndex = Get-ChildItem "dist\ElevateMC" -Recurse -Filter "index.html" -File |
    Where-Object { $_.FullName -match "app\\static" } | Select-Object -First 1
if (-not $staticIndex) { throw "The bundle is missing app\static\index.html" }
$runtimeDll = Get-ChildItem "dist\ElevateMC" -Recurse -Filter "Python.Runtime.dll" -File | Select-Object -First 1
if (-not $runtimeDll) { throw "The bundle is missing pythonnet's Python.Runtime.dll" }
$webviewDll = Get-ChildItem "dist\ElevateMC" -Recurse -Filter "WebView2Loader.dll" -File | Select-Object -First 1
if (-not $webviewDll) { throw "The bundle is missing the WebView2 loader" }
Compress-Archive -Path "dist\ElevateMC\*" -DestinationPath "dist\ElevateMC-Windows.zip" -Force
Write-Host "Built dist\ElevateMC-Windows.zip" -ForegroundColor Green

if ($SkipInstallers) {
    Write-Host "Skipping installers (-SkipInstallers)" -ForegroundColor Yellow
    exit 0
}

$vendor = Join-Path $PSScriptRoot "vendor"
New-Item -ItemType Directory -Force -Path $vendor | Out-Null
$ollama = Join-Path $vendor "OllamaSetup.exe"
if (-not $SkipOllama -and -not (Test-Path $ollama)) {
    try {
        Write-Host "Downloading the optional Local AI engine for the offline installer..."
        Invoke-WebRequest -Uri "https://ollama.com/download/OllamaSetup.exe" -OutFile $ollama -UseBasicParsing
    } catch {
        Write-Warning "Could not download OllamaSetup.exe; the offline installer will still work and the app can install Local AI from Settings."
    }
}

$iscc = $null
$command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($command) { $iscc = $command.Source }
if (-not $iscc) {
    foreach ($candidate in @(
        (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
        (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe")
    )) {
        if ($candidate -and (Test-Path $candidate)) { $iscc = $candidate; break }
    }
}
if (-not $iscc) {
    throw "Inno Setup 6.3+ was not found. Install it with: choco install innosetup -y"
}

$outputDir = Join-Path $Root "dist"
& $iscc "/DAppVersion=$NumericVersion" "/DReleaseTag=$Version" "/DOutputDir=$outputDir" "/DReleaseRepo=$ReleaseRepo" (Join-Path $PSScriptRoot "installer_web.iss")
if ($LASTEXITCODE -ne 0) { throw "Web installer build failed" }

$offlineArgs = @("/DAppVersion=$NumericVersion", "/DOutputDir=$outputDir")
if (Test-Path $ollama) { $offlineArgs += "/DBundledOllama" }
& $iscc @offlineArgs (Join-Path $PSScriptRoot "installer_offline.iss")
if ($LASTEXITCODE -ne 0) { throw "Offline installer build failed" }

Write-Host "Built:" -ForegroundColor Green
Get-ChildItem dist -Filter "ElevateMC*" | ForEach-Object { Write-Host "  $($_.FullName)" }
