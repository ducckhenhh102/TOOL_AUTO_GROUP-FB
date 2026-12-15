$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime'
$nodeDir = Join-Path $runtimeDir 'node'
$nodeExe = Join-Path $nodeDir 'node.exe'

if (Test-Path $nodeExe) {
    Write-Host "[OK] Da co Node.js portable tai $nodeExe"
    & $nodeExe -v
    exit 0
}

Write-Host "[1/3] Dang tim phien ban Node.js 22 LTS moi nhat cho Windows..."
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$version = 'v22.14.0'
try {
    $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 15
    $lts22 = $index | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1
    if ($lts22 -and $lts22.version) {
        $version = $lts22.version
    }
} catch {
    Write-Host "[!] Khong lay duoc danh sach phien ban online, dung ban mac dinh $version"
}

$zipName = "node-$version-win-x64.zip"
$downloadUrl = "https://nodejs.org/dist/$version/$zipName"
$zipPath = Join-Path $runtimeDir 'node.zip'
$extractTmp = Join-Path $runtimeDir 'node_extract_tmp'

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
if (Test-Path $extractTmp) { Remove-Item -Recurse -Force $extractTmp }
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }

Write-Host "[2/3] Dang tai $downloadUrl ..."
Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -UseBasicParsing

Write-Host "[3/3] Dang giai nen vao $nodeDir ..."
Expand-Archive -Path $zipPath -DestinationPath $extractTmp -Force
$innerDir = Get-ChildItem -Path $extractTmp -Directory | Select-Object -First 1
if (-not $innerDir) {
    throw "Khong tim thay thu muc giai nen Node.js trong $extractTmp"
}

if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }
Move-Item -Path $innerDir.FullName -Destination $nodeDir
Remove-Item -Recurse -Force $extractTmp
Remove-Item -Force $zipPath

if (-not (Test-Path $nodeExe)) {
    throw "Cai dat Node.js portable that bai: khong thay $nodeExe"
}

Write-Host "[OK] Da cai dat Node.js portable:"
& $nodeExe -v
