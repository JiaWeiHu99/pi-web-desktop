$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$buildDir = $PSScriptRoot
$svgPath = Join-Path $buildDir 'icon-src/pi-logo-on-light.svg'
$variant = if ($env:PI_ICON_VARIANT) { $env:PI_ICON_VARIANT } else { 'light' }
$outDir  = if ($variant -eq 'dark') { Join-Path $buildDir 'dark' } else { $buildDir }
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
Write-Output ('variant: ' + $variant + ' -> ' + $outDir)
if (-not (Test-Path $svgPath)) { throw "missing svg: $svgPath" }

[xml]$svg = Get-Content -Raw -Encoding UTF8 $svgPath
$ns = New-Object System.Xml.XmlNamespaceManager($svg.NameTable)
$ns.AddNamespace('s', 'http://www.w3.org/2000/svg')

$viewBox = $svg.DocumentElement.GetAttribute('viewBox')
$vb = $viewBox -split '\s+' | ForEach-Object { [double]$_ }
$srcW = $vb[2]; $srcH = $vb[3]

$paths = @()
foreach ($p in $svg.SelectNodes('//s:path', $ns)) {
  $paths += [pscustomobject]@{ D = $p.GetAttribute('d'); Fill = $p.GetAttribute('fill') }
}
if ($paths.Count -eq 0) { throw 'no <path> found in svg' }
Write-Output ("parsed {0} paths, viewBox {1}" -f $paths.Count, $viewBox)

function New-RoundedRectPath([double]$x, [double]$y, [double]$w, [double]$h, [double]$r) {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $gp.AddArc($x, $y, $d, $d, 180, 90)
  $gp.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $gp.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $gp.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $gp.CloseFigure()
  return $gp
}

function Draw-PiIcon([int]$size, [string]$outPath) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  if ($variant -eq 'dark') {
    $bgTop = [System.Drawing.Color]::FromArgb(255, 23, 28, 40)
    $bgBottom = [System.Drawing.Color]::FromArgb(255, 32, 40, 56)
    $borderColor = [System.Drawing.Color]::FromArgb(255, 64, 74, 94)
  } else {
    $bgTop = [System.Drawing.Color]::FromArgb(255, 255, 255, 255)
    $bgBottom = [System.Drawing.Color]::FromArgb(255, 230, 235, 243)
    $borderColor = [System.Drawing.Color]::FromArgb(255, 208, 217, 229)
  }

  $s = $size / 256.0
  $inset = 8 * $s
  $side = $size - 2 * $inset
  $radius = 52 * $s
  $pad = 38 * $s

  $bg = New-RoundedRectPath $inset $inset $side $side $radius
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF($inset, $inset)),
    (New-Object System.Drawing.PointF(($inset + $side), ($inset + $side))),
    $bgTop,
    $bgBottom)
  $g.FillPath($bgBrush, $bg)
  $bgBrush.Dispose()
  $borderPen = New-Object System.Drawing.Pen($borderColor, [Math]::Max(1.0, (1.6 * $s)))
  $g.DrawPath($borderPen, $bg)
  $borderPen.Dispose()

  $g.SetClip($bg)

  $box = $side - 2 * $pad
  $scale = [Math]::Min($box / $srcW, $box / $srcH)
  $drawW = $srcW * $scale
  $drawH = $srcH * $scale
  $offX = $inset + ($side - $drawW) / 2 - $vb[0] * $scale
  $offY = $inset + ($side - $drawH) / 2 - $vb[1] * $scale

  $old = $g.Save()
  $g.TranslateTransform([single]$offX, [single]$offY)
  $g.ScaleTransform([single]$scale, [single]$scale)
  foreach ($p in $paths) {
    $path = ConvertFrom-SvgPathData $p.D
    $color = [System.Drawing.ColorTranslator]::FromHtml($p.Fill)
    $brush = New-Object System.Drawing.SolidBrush($color)
    $g.FillPath($brush, $path)
    $brush.Dispose()
    $path.Dispose()
  }
  $g.Restore($old)

  $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ('generated {0} ({1} bytes)' -f $outPath, (Get-Item $outPath).Length)
}

function ConvertFrom-SvgPathData([string]$d) {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $tokens = [regex]::Matches($d, '[MmLlHhVvZzCcSsQqTtAa]|-?\d*\.?\d+(?:[eE][-+]?\d+)?') | ForEach-Object { $_.Value }
  $i = 0; $cmd = ''; $cx = 0.0; $cy = 0.0; $startX = 0.0; $startY = 0.0
  $supported = 'MmLlHhVvZz'
  while ($i -lt $tokens.Count) {
    if ($tokens[$i] -match '^[A-Za-z]$') { $cmd = $tokens[$i]; $i++ }
    if ($cmd -notmatch "[$supported]") { throw "unsupported svg command '$cmd' in $d" }
    $rel = $cmd -cmatch '^[a-z]$'
    $c = $cmd.ToUpperInvariant()
    switch ($c) {
      'M' {
        $x = [double]$tokens[$i]; $y = [double]$tokens[$i+1]; $i += 2
        if ($rel -and ($cx -ne 0 -or $cy -ne 0)) { $x += $cx; $y += $cy }
        $gp.StartFigure(); $cx = $x; $cy = $y; $startX = $x; $startY = $y
        $cmd = if ($rel) { 'l' } else { 'L' }
      }
      'L' {
        $x = [double]$tokens[$i]; $y = [double]$tokens[$i+1]; $i += 2
        if ($rel) { $x += $cx; $y += $cy }
        $gp.AddLine([single]$cx, [single]$cy, [single]$x, [single]$y); $cx = $x; $cy = $y
      }
      'H' {
        $x = [double]$tokens[$i]; $i += 1
        if ($rel) { $x += $cx }
        $gp.AddLine([single]$cx, [single]$cy, [single]$x, [single]$cy); $cx = $x
      }
      'V' {
        $y = [double]$tokens[$i]; $i += 1
        if ($rel) { $y += $cy }
        $gp.AddLine([single]$cx, [single]$cy, [single]$cx, [single]$y); $cy = $y
      }
      'Z' {
        $gp.CloseFigure(); $cx = $startX; $cy = $startY
      }
    }
  }
  return $gp
}

$sizes = @(16, 24, 32, 48, 64, 128, 256)
foreach ($sz in $sizes) {
  Draw-PiIcon $sz (Join-Path $outDir ("icon-{0}.png" -f $sz))
}
Copy-Item (Join-Path $outDir 'icon-256.png') (Join-Path $outDir 'icon.png') -Force

$icoSizes = @(256, 64, 48, 32, 24, 16)
$entries = foreach ($sz in $icoSizes) {
  $png = [System.IO.File]::ReadAllBytes((Join-Path $outDir ("icon-{0}.png" -f $sz)))
  [pscustomobject]@{ Size = $sz; Bytes = $png }
}
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$entries.Count)
$offset = 6 + 16 * $entries.Count
foreach ($e in $entries) {
  $bw.Write([byte]$(if ($e.Size -eq 256) { 0 } else { $e.Size }))
  $bw.Write([byte]$(if ($e.Size -eq 256) { 0 } else { $e.Size }))
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]32)
  $bw.Write([uint32]$e.Bytes.Length)
  $bw.Write([uint32]$offset)
  $offset += $e.Bytes.Length
}
foreach ($e in $entries) { $bw.Write($e.Bytes) }
$bw.Flush()
$icoPath = Join-Path $outDir 'icon.ico'
[System.IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
$bw.Dispose(); $ms.Dispose()
Write-Output ("icon.ico written: {0} bytes ({1}px)" -f (Get-Item $icoPath).Length, ($icoSizes -join ','))
