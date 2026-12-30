$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$vendorRoot = Join-Path $projectRoot 'public/vendor'
New-Item -ItemType Directory -Force -Path $vendorRoot | Out-Null
$assets = [ordered]@{
    'bootstrap.min.css' = 'https://cdn.jsdelivr.net/npm/bootstrap@4.6.2/dist/css/bootstrap.min.css'
    'bootstrap.bundle.min.js' = 'https://cdn.jsdelivr.net/npm/bootstrap@4.6.2/dist/js/bootstrap.bundle.min.js'
    'jquery.slim.min.js' = 'https://code.jquery.com/jquery-3.5.1.slim.min.js'
    'fontawesome.min.css' = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/5.15.4/css/all.min.css'
    'boxicons.min.css' = 'https://unpkg.com/boxicons@2.1.4/css/boxicons.min.css'
    'chart.umd.js' = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.js'
    'chartjs-plugin-datalabels.min.js' = 'https://cdn.jsdelivr.net/npm/chartjs-plugin-datalabels@2.0.0/dist/chartjs-plugin-datalabels.min.js'
    'exceljs.min.js' = 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js'
    'fonts.css' = 'https://fonts.googleapis.com/css2?family=Cinzel:wght@700;900&family=Inter:wght@300;400;600;700;800;900&display=swap'
}
foreach ($entry in $assets.GetEnumerator()) {
    $target = Join-Path $vendorRoot $entry.Key
    Invoke-WebRequest -Uri $entry.Value -OutFile $target
    if ($entry.Key.EndsWith('.css')) {
        $css = Get-Content -LiteralPath $target -Raw
        foreach ($match in [regex]::Matches($css, 'url\(([^)]+)\)')) {
            $reference = $match.Groups[1].Value.Trim('"', "'")
            if ($reference.StartsWith('data:')) { continue }
            $uri = [uri]::new([uri]$entry.Value, $reference)
            $name = ($entry.Key -replace '\.css$', '') + '-' + [IO.Path]::GetFileName($uri.AbsolutePath)
            Invoke-WebRequest -Uri $uri.AbsoluteUri -OutFile (Join-Path $vendorRoot $name)
            $css = $css.Replace($match.Value, "url('$name')")
        }
        Set-Content -LiteralPath $target -Value $css -Encoding utf8
    }
}
Write-Output 'Offline browser assets downloaded to public/vendor.'
