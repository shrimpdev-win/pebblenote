# Renders the PebbleNote app icon (Concept 05 · Bold Pop Cairn: 3-tier stacked pebbles + sticky note).
# Usage: powershell -File make-icon.ps1 -Out app-icon.png ; then `pnpm tauri icon <png>`.
param([string]$Out = "app-icon.png")
Add-Type -AssemblyName System.Drawing

$size = 1024
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

function RoundedRect([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 2 * $r
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$inkColor = [System.Drawing.Color]::FromArgb(255, 17, 17, 17)
$inkBrush = New-Object System.Drawing.SolidBrush $inkColor
$tilePen  = New-Object System.Drawing.Pen $inkColor, 28
$tilePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$pebblePen = New-Object System.Drawing.Pen $inkColor, 26
$pebblePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

# 1. Cream Tile with thick border
$tile = RoundedRect 64 64 896 896 210
$tileBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 253, 245))
$g.FillPath($tileBrush, $tile)
$g.DrawPath($tilePen, $tile)

# 2. Bottom Pebble (Cyan/Blue #5CE1E6) + Hard Shadow
$g.FillEllipse($inkBrush, 226, 630, 620, 236)
$cyanBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 92, 225, 230))
$g.FillEllipse($cyanBrush, 202, 602, 620, 236)
$g.DrawEllipse($pebblePen, 202, 602, 620, 236)

# 3. Middle Pebble (Pink #FF7AB8, rotated -4 deg) + Hard Shadow
$state = $g.Save()
$g.TranslateTransform(534, 536)
$g.RotateTransform(-4)
$g.TranslateTransform(-534, -536)
$g.FillEllipse($inkBrush, 269, 424, 530, 224)
$g.Restore($state)

$state = $g.Save()
$g.TranslateTransform(512, 510)
$g.RotateTransform(-4)
$g.TranslateTransform(-512, -510)
$pinkBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 122, 184))
$g.FillEllipse($pinkBrush, 247, 398, 530, 224)
$g.DrawEllipse($pebblePen, 247, 398, 530, 224)
$g.Restore($state)

# 4. Top Pebble (Yellow Sticky Note #FFE14D, rotated +3 deg) + Hard Shadow
$state = $g.Save()
$g.TranslateTransform(524, 336)
$g.RotateTransform(3)
$g.TranslateTransform(-524, -336)
$topShadow = RoundedRect 284 206 480 260 130
$g.FillPath($inkBrush, $topShadow)
$g.Restore($state)

$state = $g.Save()
$g.TranslateTransform(504, 312)
$g.RotateTransform(3)
$g.TranslateTransform(-504, -312)
$yellowBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 225, 77))
$topPebble = RoundedRect 264 182 480 260 130
$g.FillPath($yellowBrush, $topPebble)
$g.DrawPath($pebblePen, $topPebble)
$g.Restore($state)

# 5. Bold Note Lines inside Top Pebble
$state = $g.Save()
$g.TranslateTransform(370, 268)
$g.RotateTransform(3)
$g.TranslateTransform(-370, -268)
$line1 = RoundedRect 370 268 260 34 17
$g.FillPath($inkBrush, $line1)
$g.Restore($state)

$state = $g.Save()
$g.TranslateTransform(370, 332)
$g.RotateTransform(3)
$g.TranslateTransform(-370, -332)
$line2 = RoundedRect 370 332 170 34 17
$g.FillPath($inkBrush, $line2)
$g.Restore($state)

$g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
"saved $Out"
