@echo off
setlocal
title Elevate MC - Setup and Launch (local)
cd /d "%~dp0"

where powershell >nul 2>nul
if errorlevel 1 (
    echo.
    echo Windows PowerShell was not found. This launcher needs PowerShell 5.1 or newer.
    echo.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install_launcher.ps1"
set "RC=%errorlevel%"

if not "%RC%"=="0" (
    echo.
    echo Elevate MC could not start. See the messages above.
    echo.
    pause
)

exit /b %RC%
