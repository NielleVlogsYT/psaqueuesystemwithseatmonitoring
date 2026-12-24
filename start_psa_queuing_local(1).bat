@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"

set LOCAL_MODE=1
set HOST=0.0.0.0
set PSA_SYSTEM_NAME=PSA Queuing
set LOCAL_DB_PATH=%~dp0data\psa-queuing-local.json
set LOCAL_ADMIN_EMAIL=admin@psa.local
if "%LOCAL_ADMIN_PASSWORD%"=="" set LOCAL_ADMIN_PASSWORD=Admin@12345

rem --- MySQL database settings ---
rem Set MYSQL_PASSWORD as a Windows environment variable, or type it after the = below.
if "%PSA_DB_DRIVER%"=="" set PSA_DB_DRIVER=mysql
if "%MYSQL_HOST%"=="" set MYSQL_HOST=127.0.0.1
if "%MYSQL_PORT%"=="" set MYSQL_PORT=3306
if "%MYSQL_USER%"=="" set MYSQL_USER=root
if "%MYSQL_DATABASE%"=="" set MYSQL_DATABASE=psa_queuing
if "%MYSQL_PASSWORD%"=="" set MYSQL_PASSWORD=Crestia09

if not exist "server.js" (
    echo ERROR: server.js was not found in this folder.
    echo Open this script from the PSAQueue_local folder.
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
        set PORT=%%p
        goto :portFound
    )
)

:portFound
if "%PORT%"=="" set PORT=3000

echo Starting PSA Queuing local system...
echo Local admin email: %LOCAL_ADMIN_EMAIL%
echo Local admin password: %LOCAL_ADMIN_PASSWORD%
echo Local port: %PORT%
echo Database: %PSA_DB_DRIVER% (%MYSQL_USER%@%MYSQL_HOST%:%MYSQL_PORT%/%MYSQL_DATABASE%)
echo Log file: %~dp0local-server.log
echo Node: %NODE_EXE%

start "PSA Queuing Local Server" /min cmd /c "call "%NODE_EXE%" server.js > local-server.log 2>&1"

echo Waiting for the server to start...
timeout /t 4 /nobreak >nul

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/api/config' -TimeoutSec 5; if ($r.StatusCode -ne 200) { exit 1 } } catch { exit 1 }" >nul 2>nul
if errorlevel 1 (
    echo.
    echo ERROR: PSA Queuing did not start successfully.
    echo Check this file for details:
    echo %~dp0local-server.log
    echo.
    type local-server.log
    pause
    exit /b 1
)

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

start "" "http://%IP%:%PORT%/login.html"
pause
