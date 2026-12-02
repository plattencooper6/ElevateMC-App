# Elevate MC - developer setup and launcher (Windows)
#
# Double-click start_app.bat. This script will:
#   1. Find Python 3.11+ (or download and install the official Python 3.13
#      build from python.org for the current user, adding it to PATH).
#   2. Create/repair the local .venv.
#   3. Install the app requirements when they change.
#   4. Start the app at http://127.0.0.1:8765/.
#
# No administrator rights are needed: Python is installed per-user.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = $PSScriptRoot
$venvDir = Join-Path $root '.venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
$requirements = Join-Path $root 'requirements.txt'
$pythonVersion = '3.13.9'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
    # Older .NET builds already negotiate TLS 1.2; nothing to do.
}

function Write-Header {
    Write-Host ''
    Write-Host '  Elevate MC - Workspace' -ForegroundColor Cyan
    Write-Host '  Local-first AI document workspace' -ForegroundColor DarkGray
    Write-Host ''
}

function Write-Step([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Get-PythonVersion([string]$Exe) {
    if ([string]::IsNullOrWhiteSpace($Exe) -or -not (Test-Path -LiteralPath $Exe)) {
        return $null
    }
    try {
        $out = & $Exe -c "import sys; print('%d.%d.%d' % sys.version_info[:3])" 2>$null
        $text = ([string]$out).Trim()
        if ($LASTEXITCODE -eq 0 -and $text -match '^(\d+)\.(\d+)\.(\d+)') {
            return [version]$Matches[0]
        }
    } catch {
        # Not a usable Python (or a Windows Store alias); ignore it.
    }
    return $null
}

function Test-SupportedPython([string]$Exe) {
    $version = Get-PythonVersion $Exe
    return ($null -ne $version -and $version.Major -eq 3 -and $version.Minor -ge 11)
}

function Get-PythonCandidates {
    $candidates = New-Object System.Collections.Generic.List[string]

    # A working local environment is the fastest path.
    $candidates.Add($venvPython)

    # The py launcher, if present.
    $py = Get-Command py -ErrorAction SilentlyContinue
    if ($py -and $py.Source -and $py.Source -notmatch '\\WindowsApps\\') {
        try {
            $out = & py -3 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                $candidates.Add(([string]$out).Trim())
            }
        } catch {
            # No py launcher; keep looking.
        }
    }

    # python / python3 on PATH, but skip the Microsoft Store execution alias.
    foreach ($name in @('python', 'python3')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -and $cmd.Source -notmatch '\\WindowsApps\\') {
            $candidates.Add($cmd.Source)
        }
    }

    # Common per-user and all-users install locations.
    $globRoots = @()
    if ($env:LOCALAPPDATA) { $globRoots += (Join-Path $env:LOCALAPPDATA 'Programs\Python') }
    if ($env:ProgramFiles) { $globRoots += $env:ProgramFiles }
    if ($env:ProgramW6432) { $globRoots += $env:ProgramW6432 }
    if (${env:ProgramFiles(x86)}) { $globRoots += ${env:ProgramFiles(x86)} }
    foreach ($globRoot in $globRoots) {
        if (Test-Path -LiteralPath $globRoot) {
            Get-ChildItem -Path (Join-Path $globRoot 'Python3*\python.exe') -ErrorAction SilentlyContinue |
                ForEach-Object { $candidates.Add($_.FullName) }
        }
    }

    # Registry entries catch custom install directories.
    foreach ($regRoot in @(
            'HKCU:\Software\Python\PythonCore',
            'HKLM:\Software\Python\PythonCore',
            'HKLM:\Software\WOW6432Node\Python\PythonCore')) {
        if (Test-Path $regRoot) {
            Get-ChildItem $regRoot -ErrorAction SilentlyContinue | ForEach-Object {
                $installKey = Join-Path $_.PSPath 'InstallPath'
                if (Test-Path $installKey) {
                    try {
                        $dir = (Get-Item $installKey).GetValue('')
                        if ($dir) {
                            $candidates.Add((Join-Path $dir 'python.exe'))
                        }
                    } catch {
                        # Ignore unreadable registry entries.
                    }
                }
            }
        }
    }

    return $candidates | Select-Object -Unique
}

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ';'
}

function Install-Python {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) {
        $arch = $env:PROCESSOR_ARCHITEW6432
    }
    if ($arch -eq 'ARM64') {
        $packageSuffix = '-arm64'
    } elseif ($arch -eq 'x86') {
        $packageSuffix = ''
    } else {
        $packageSuffix = '-amd64'
    }
    $url = "https://www.python.org/ftp/python/$pythonVersion/python-$pythonVersion$packageSuffix.exe"
    $installer = Join-Path $env:TEMP "python-$pythonVersion$packageSuffix.exe"
    $installLog = Join-Path $env:TEMP 'brain-python-install.log'

    Write-Step "Python 3.11+ was not found. Downloading Python $pythonVersion from python.org..."
    Write-Host '    This is a one-time, per-user install. No administrator rights needed.'

    if (Test-Path -LiteralPath $installer) {
        Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
    }

    $downloaded = $false
    for ($attempt = 1; $attempt -le 2 -and -not $downloaded; $attempt++) {
        try {
            Invoke-WebRequest -Uri $url -OutFile $installer -UseBasicParsing
            $downloaded = (Test-Path -LiteralPath $installer) -and ((Get-Item -LiteralPath $installer).Length -gt 1MB)
        } catch {
            if ($attempt -eq 2) {
                throw "Could not download Python from python.org. Check your internet connection and try again. ($($_.Exception.Message))"
            }
            Start-Sleep -Seconds 2
        }
    }
    if (-not $downloaded) {
        throw 'The Python download did not finish. Check your internet connection and try again.'
    }

    # Avoid the SmartScreen prompt for a file we just downloaded from python.org.
    try {
        Unblock-File -LiteralPath $installer -ErrorAction SilentlyContinue
    } catch {
        # Older systems do not support Unblock-File; continue.
    }

    # Refuse to execute anything whose Authenticode signature is not strictly Valid.
    try {
        $sig = Get-AuthenticodeSignature -FilePath $installer
    } catch {
        throw "Could not verify the downloaded Python installer signature: $($_.Exception.Message)"
    }
    if ($sig.Status -ne 'Valid') {
        throw "The downloaded Python installer failed its signature check (status: $($sig.Status)). Delete the file from your TEMP folder and try again."
    }

    Write-Step 'Installing Python for your Windows account and adding it to PATH...'
    $installArgs = @(
        '/quiet',
        'InstallAllUsers=0',
        'PrependPath=1',
        'Include_launcher=1',
        'Include_test=0',
        'Include_doc=0',
        'Include_pip=1',
        'Include_tcltk=1',
        'Shortcuts=0',
        '/log', ('"{0}"' -f $installLog)
    )
    $proc = Start-Process -FilePath $installer -ArgumentList $installArgs -Wait -PassThru
    if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
        throw "The Python installer exited with code $($proc.ExitCode). See $installLog for details."
    }

    Refresh-ProcessPath
    Start-Sleep -Seconds 1

    $installed = $null
    foreach ($candidate in (Get-PythonCandidates)) {
        if (Test-SupportedPython $candidate) {
            $installed = $candidate
            break
        }
    }
    if (-not $installed) {
        throw 'Python was installed, but it could not be found. Close this window, open a new one, and run start_app.bat again.'
    }
    return $installed
}

function Find-BasePython {
    foreach ($candidate in (Get-PythonCandidates)) {
        if (Test-SupportedPython $candidate) {
            return $candidate
        }
    }
    return Install-Python
}

function New-AppEnvironment([string]$basePython) {
    if (Test-Path -LiteralPath $venvDir) {
        Write-Step 'The existing .venv is not usable. Rebuilding it...'
        try {
            Remove-Item -LiteralPath $venvDir -Recurse -Force
        } catch {
            throw 'Could not rebuild .venv. Close Elevate MC if it is running, then run start_app.bat again.'
        }
    }

    Write-Step 'Creating the app environment (.venv)...'
    & $basePython -m venv $venvDir
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython)) {
        throw 'Could not create the .venv environment.'
    }
}

try {
    Write-Header

    Write-Step 'Checking for Python 3.11 or newer...'
    $basePython = $null
    if (Test-SupportedPython $venvPython) {
        Write-Host "    Using the existing environment: $venvPython" -ForegroundColor DarkGray
    } else {
        $basePython = Find-BasePython
        Write-Host "    Using Python $((Get-PythonVersion $basePython)): $basePython" -ForegroundColor DarkGray
        New-AppEnvironment $basePython
    }

    $venvVersion = Get-PythonVersion $venvPython
    if (-not $venvVersion -or $venvVersion.Major -ne 3 -or $venvVersion.Minor -lt 11) {
        if (-not $basePython) {
            $basePython = Find-BasePython
        }
        New-AppEnvironment $basePython
    }

    $requirementsHash = (Get-FileHash -LiteralPath $requirements -Algorithm SHA256).Hash
    $stamp = Join-Path $venvDir '.brain-requirements.sha256'
    $needsDependencies = $true
    if (Test-Path -LiteralPath $stamp) {
        $oldHash = (Get-Content -LiteralPath $stamp -Raw).Trim()
        $needsDependencies = ($oldHash -ne $requirementsHash)
    }

    if ($needsDependencies) {
        Write-Step 'Installing app dependencies (this can take a few minutes on the first run)...'
        & $venvPython -m pip install --disable-pip-version-check --no-input --upgrade pip
        if ($LASTEXITCODE -ne 0) {
            throw 'Could not upgrade pip. Check your internet connection and try again.'
        }
        & $venvPython -m pip install --disable-pip-version-check --no-input -r $requirements
        if ($LASTEXITCODE -ne 0) {
            throw 'Could not install the app requirements. Check your internet connection and try again.'
        }
        Set-Content -LiteralPath $stamp -Value $requirementsHash -Encoding ASCII
    } else {
        Write-Host '    Dependencies are already up to date.' -ForegroundColor DarkGray
    }

    $port = if ($env:BRAIN_PORT) { $env:BRAIN_PORT } else { '8765' }
    Write-Host ''
    Write-Host "Starting Elevate MC at http://127.0.0.1:$port/" -ForegroundColor Green
    Write-Host 'Leave this window open. Press Ctrl+C to stop the app.' -ForegroundColor DarkGray
    Write-Host ''

    Push-Location -LiteralPath $root
    try {
        & $venvPython run.py
        $exitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    # Ctrl+C / window close are normal ways to stop a local server.
    if ($exitCode -ne 0 -and $exitCode -ne -1073741510 -and $exitCode -ne 3221225786) {
        exit $exitCode
    }
    exit 0
} catch {
    Write-Host ''
    Write-Host "Setup failed: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host ''
    Write-Host 'Things to try:' -ForegroundColor Yellow
    Write-Host '  - Check your internet connection (the first run downloads Python and packages).'
    Write-Host '  - Close any running copy of Elevate MC and run start_app.bat again.'
    Write-Host '  - If a firewall or proxy blocks python.org or PyPI, allow them and retry.'
    Write-Host ''
    exit 1
}
