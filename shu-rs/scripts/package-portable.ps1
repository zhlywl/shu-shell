param(
  [string]$TargetDir = (Join-Path (Split-Path $PSScriptRoot -Parent) "target\release"),
  [string]$OutDir = (Join-Path (Split-Path $PSScriptRoot -Parent) "release-out")
)
$ErrorActionPreference = "Stop"
$projectRoot = Split-Path $PSScriptRoot -Parent
Add-Type -AssemblyName System.IO.Compression.FileSystem

$exeSrc = Join-Path $TargetDir "shu-rs.exe"
if (-not (Test-Path $exeSrc)) { throw "Missing built exe: $exeSrc" }

$dllSrc = Join-Path $TargetDir "WebView2Loader.dll"
if (-not (Test-Path $dllSrc)) {
  $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } elseif ($HOME) { Join-Path $HOME ".cargo" } else { $env:USERPROFILE + "\.cargo" }
  $found = Get-ChildItem -Path (Join-Path $cargoHome "registry\src") -Filter "WebView2Loader.dll" -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "webview2-com-sys-" -and $_.FullName -match "\\x64\\" } | Select-Object -First 1
  if (-not $found) { throw "WebView2Loader.dll not found under cargo home $cargoHome" }
  $dllSrc = $found.FullName
}

if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
$stage = Join-Path $OutDir "stage"
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item $exeSrc (Join-Path $stage "枢浏览器.exe")
Copy-Item $dllSrc (Join-Path $stage "WebView2Loader.dll")
$readmeTxt = [System.IO.File]::ReadAllText((Join-Path $projectRoot "使用说明.txt"), [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText((Join-Path $stage "使用说明.txt"), $readmeTxt, (New-Object System.Text.UTF8Encoding($true)))

$zipPath = Join-Path $OutDir "shu-browser-2.0.0-rust-win-x64-portable.zip"
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Remove-Item $stage -Recurse -Force

$hash = (Get-FileHash $zipPath -Algorithm SHA256).Hash
"$hash  shu-browser-2.0.0-rust-win-x64-portable.zip" | Set-Content (Join-Path $OutDir "SHA256SUMS.txt") -Encoding UTF8
Write-Output "Packaged: $zipPath (SHA256=$hash)"
