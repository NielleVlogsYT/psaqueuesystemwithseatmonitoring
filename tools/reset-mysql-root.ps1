# Resets the MySQL root password and creates the 'psa' user PSA Queuing connects with.
# Run once from an Administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File tools\reset-mysql-root.ps1
$ErrorActionPreference = 'Stop'

$service   = 'MySQL96'
$configDir = 'C:\ProgramData\MySQL\MySQL Server 9.6'
$myIni     = Join-Path $configDir 'my.ini'
$initFile  = Join-Path $configDir 'psa-reset-init.sql'
$psaUser   = 'psa'
$psaPass   = 'kAqQV7il7ykREWmkO69x'   # must match MYSQL_PASSWORD in start_psa_queuing_local.bat

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this script from PowerShell opened with "Run as administrator".'
}

$secure  = Read-Host 'New MySQL root password' -AsSecureString
$confirm = Read-Host 'Type it again' -AsSecureString
$rootPass  = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
$rootPass2 = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($confirm))
if (-not $rootPass -or $rootPass -ne $rootPass2) { throw 'Passwords are empty or do not match. Nothing was changed.' }
$rootSql = $rootPass.Replace('\', '\\').Replace("'", "''")

$originalBytes = [IO.File]::ReadAllBytes($myIni)
$originalIni = [Text.Encoding]::UTF8.GetString($originalBytes)
Copy-Item $myIni "$myIni.before-psa-reset" -Force

try {
    @"
ALTER USER 'root'@'localhost' IDENTIFIED BY '$rootSql';
CREATE USER IF NOT EXISTS '$psaUser'@'localhost' IDENTIFIED BY '$psaPass';
ALTER USER '$psaUser'@'localhost' IDENTIFIED BY '$psaPass';
GRANT ALL PRIVILEGES ON ``psa\_%``.* TO '$psaUser'@'localhost';
FLUSH PRIVILEGES;
"@ | Set-Content -Path $initFile -Encoding ASCII
    icacls $initFile /grant 'NT AUTHORITY\NetworkService:R' | Out-Null

    # Have the service run the SQL file once on startup.
    $withInit = $originalIni -replace '(?m)^\[mysqld\]\s*$', "[mysqld]`r`ninit-file=`"$($initFile.Replace('\', '/'))`""
    if ($withInit -eq $originalIni) { throw "No [mysqld] section found in $myIni" }
    [IO.File]::WriteAllText($myIni, $withInit, (New-Object Text.UTF8Encoding($false)))

    Write-Host 'Restarting MySQL with the reset file...'
    Restart-Service $service -Force
    Start-Sleep -Seconds 5
}
finally {
    [IO.File]::WriteAllBytes($myIni, $originalBytes)
    Remove-Item $initFile -Force -ErrorAction SilentlyContinue
}

Write-Host 'Restarting MySQL normally...'
Restart-Service $service -Force
Start-Sleep -Seconds 3

$mysql = 'C:\Program Files\MySQL\MySQL Server 9.6\bin\mysql.exe'
$env:MYSQL_PWD = $psaPass
& $mysql -u $psaUser -e "SELECT CURRENT_USER() AS connected_as;"
$loginOk = $LASTEXITCODE -eq 0
Remove-Item Env:MYSQL_PWD
if ($loginOk) {
    Write-Host "Done. Root password reset; PSA Queuing user '$psaUser' is ready." -ForegroundColor Green
} else {
    Write-Host "MySQL restarted but the '$psaUser' login failed. Check the error log in $configDir\Data." -ForegroundColor Red
}
