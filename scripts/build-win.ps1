# 一键构建 Windows 便携版：在工程根目录执行
#   powershell -ExecutionPolicy Bypass -File scripts\build-win.ps1
# 产物：dist\枢浏览器-win32-x64\枢浏览器.exe（双击即用，不写注册表，不需要安装）

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path '.\node_modules\electron\dist\electron.exe')) {
  Write-Host '先装依赖：npm install'
  exit 1
}

$out = Join-Path $root 'dist\枢浏览器-win32-x64'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null

Copy-Item -Path '.\node_modules\electron\dist\*' -Destination $out -Recurse -Force
Remove-Item -LiteralPath (Join-Path $out 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue

$app = Join-Path $out 'resources\app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item '.\main.js', '.\preload.js', '.\package.json' -Destination $app -Force
Copy-Item '.\engine', '.\renderer', '.\docs' -Destination $app -Recurse -Force

Rename-Item -LiteralPath (Join-Path $out 'electron.exe') -NewName '枢浏览器.exe'
Remove-Item -LiteralPath (Join-Path $out 'debug.log') -Force -ErrorAction SilentlyContinue

$size = [math]::Round((Get-ChildItem $out -Recurse | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Host "完成：$out（$size MB）"
Write-Host '双击 枢浏览器.exe 即可运行；用户数据在 %APPDATA%\枢浏览器'