@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"

set SERVER_DIR=%~dp0..
set PSA_DB_DRIVER=json
set LOCAL_MODE=1
set HOST=0.0.0.0
set PSA_SYSTEM_NAME=PSA Queuing
set LOCAL_DB_PATH=%~dp0psa-queue-server\data\psa-queuing-local.json
set LOCAL_ADMIN_EMAIL=admin@psa.local
if "%LOCAL_ADMIN_PASSWORD%"=="" set LOCAL_ADMIN_PASSWORD=Admin@12345

if not exist "%SERVER_DIR%\server\server.js" (
    echo ERROR: server\server.js was not found in:
    echo %SERVER_DIR%
    pause
    exit /b 1
)

set "NODE_EXE="
for /f "delims=" %%n in ('where node 2^>nul') do (
    set "NODE_EXE=%%n"
    goto :nodeFound
)

if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"

if not defined NODE_EXE (
    echo ERROR: Node.js is not installed or is not available in PATH.
    echo Install Node.js on this PC, then close this window and run this script again.
    pause
    exit /b 1
)

:nodeFound
set PORT=
for /l %%p in (3000,1,3010) do (
    netstat -ano | findstr /c:":%%p " | findstr /i "LISTENING" >nul
    if errorlevel 1 (
        if not defined PORT set PORT=%%p
    ) else (
        rem A second server would hand out the same ticket numbers, so reuse the one that is running.
        curl.exe -s -m 5 --noproxy * http://127.0.0.1:%%p/api/config 2>nul | findstr /c:"localMode" >nul
        if not errorlevel 1 (
            set PORT=%%p
            echo PSA Queuing is already running. Opening it on port %%p...
            goto :findAddress
        )
    )
)

if "%PORT%"=="" set PORT=3000

echo Starting PSA Queuing local system...
echo Local admin email: %LOCAL_ADMIN_EMAIL%
echo Local admin password: %LOCAL_ADMIN_PASSWORD%
echo Local port: %PORT%
echo Log file: %~dp0local-server.log
echo Node: %NODE_EXE%

start "PSA Queuing Local Server" /min /d "%SERVER_DIR%" cmd /c "call "%NODE_EXE%" server\server.js > "%~dp0local-server.log" 2>&1"

echo Waiting for the server to start...
timeout /t 4 /nobreak >nul

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/api/config' -TimeoutSec 5; if ($r.StatusCode -ne 200) { exit 1 } } catch { exit 1 }" >nul 2>nul
if errorlevel 1 (
    echo.
    echo ERROR: PSA Queuing did not start successfully.
    echo Check this file for details:
    echo %~dp0local-server.log
    echo.
    type "%~dp0local-server.log"
    pause
    exit /b 1
)

:findAddress
echo localhost:%PORT%> "%~dp0psa-queuing.url.txt"
echo localhost:%PORT%> "%~dp0psa-queue.url.txt"

echo Finding local IP address...
for /f "usebackq tokens=*" %%a in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$ip = (Get-CimInstance Win32_NetworkAdapterConfiguration | Where-Object { $_.IPEnabled -and $_.DefaultIPGateway } | ForEach-Object { $_.IPAddress } | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1); if ($ip) { $ip }"`) do (
    set IP=%%a
)

if "%IP%"=="" (
    for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do (
        set IP=%%a
        set IP=!IP: =!
        goto :launchBrowser
    )
)

:launchBrowser
if "%IP%"=="" set IP=localhost

echo.
echo PSA Queuing is running.
echo PC URL: http://127.0.0.1:%PORT%/login.html
echo Tablet URL: http://%IP%:%PORT%/login.html
echo Kiosk URL: http://%IP%:%PORT%/getTicketNumberV2.html
echo Display URL: http://%IP%:%PORT%/queue_Status.html
echo.
echo Keep this PC turned on and connected to the same network as the tablet.
echo.

if exist "%~dp0PSA_Queuing_Browser.exe" (
    start "" "%~dp0PSA_Queuing_Browser.exe"
) else (
    start "" "http://%IP%:%PORT%/login.html"
)

pause
