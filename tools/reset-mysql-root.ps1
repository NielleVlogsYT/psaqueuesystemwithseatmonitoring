# Resets the MySQL root password, gives the 'psa' user PSA Queuing connects with a new
# random password, and saves that login in the git-ignored .env file.
# Run once from an Administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File tools\reset-mysql-root.ps1
$ErrorActionPreference = 'Stop'

$rng       = [Security.Cryptography.RandomNumberGenerator]::Create()
$installed = @(Get-CimInstance Win32_Service -Filter "Name LIKE 'MySQL%'")
if ($installed.Count -ne 1 -or $installed[0].PathName -notmatch '^"([^"]+)\\mysqld\.exe"\s+--defaults-file="([^"]+)"') {
    throw 'Expected exactly one installed MySQL service. Nothing was changed.'
}
$binDir    = $Matches[1]
$myIni     = $Matches[2]
$service   = $installed[0].Name
$configDir = Split-Path $myIni -Parent
$initFile  = Join-Path $configDir 'psa-reset-init.sql'
$psaUser   = 'psa'
$psaPass   = -join ((1..24) | ForEach-Object { $b = New-Object byte[] 1; $rng.GetBytes($b); $b[0].ToString('x2') })
$envFile   = Join-Path (Split-Path $PSScriptRoot -Parent) '.env'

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

$mysql = Join-Path $binDir 'mysql.exe'
$env:MYSQL_PWD = $psaPass
& $mysql -u $psaUser -e "SELECT CURRENT_USER() AS connected_as;"
$loginOk = $LASTEXITCODE -eq 0
Remove-Item Env:MYSQL_PWD
if ($loginOk) {
    $kept = @(Get-Content $envFile -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch '^\s*MYSQL_(USER|PASSWORD)\s*=' })
    [IO.File]::WriteAllLines($envFile, [string[]]($kept + "MYSQL_USER=$psaUser" + "MYSQL_PASSWORD=$psaPass"))
    Write-Host "Done. Root password reset; PSA Queuing user '$psaUser' is ready and saved in .env. Restart PSA Queuing." -ForegroundColor Green
} else {
    Write-Host "MySQL restarted but the '$psaUser' login failed. Check the error log in $configDir\Data." -ForegroundColor Red
}
