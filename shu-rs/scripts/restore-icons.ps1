# Generate the 5 solid-color preset icons (256x256 PNG inside ICO) before cargo build.
# ui/*.ico are gitignored binary assets; main.rs / win32ui.rs embed them via include_bytes!.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = Split-Path $PSScriptRoot -Parent
$outDir = Join-Path $root 'ui'
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
$colors = @{
  'logo.ico' = @(47, 93, 138)
  'preset-ink.ico' = @(47, 93, 138)
  'preset-brass.ico' = @(156, 107, 47)
  'preset-moss.ico' = @(75, 107, 74)
  'preset-wine.ico' = @(140, 63, 74)
  'preset-sakura.ico' = @(212, 87, 124)
}
foreach ($name in $colors.Keys) {
  $rgb = $colors[$name]
  $bmp = New-Object System.Drawing.Bitmap 256, 256
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(255, $rgb[0], $rgb[1], $rgb[2]))
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $png = $ms.ToArray()
  $ms.Dispose()
  $msIco = New-Object System.IO.MemoryStream
  $w = New-Object System.IO.BinaryWriter $msIco
  $w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]1)
  $w.Write([Byte]0); $w.Write([Byte]0); $w.Write([Byte]0); $w.Write([Byte]0)
  $w.Write([UInt16]1); $w.Write([UInt16]32)
  $w.Write([UInt32]$png.Length); $w.Write([UInt32]22)
  $w.Write($png)
  $w.Flush()
  [System.IO.File]::WriteAllBytes((Join-Path $outDir $name), $msIco.ToArray())
  $w.Dispose(); $msIco.Dispose()
}
Write-Output 'Icons restored.'
