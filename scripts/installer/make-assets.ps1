# Rebuild the NSIS artwork from the existing icon and the app's note palette.
# Windows PowerShell + System.Drawing only; no extra build dependency.
param([string]$OutputDirectory = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'src-tauri/windows/assets' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

function Get-Color([string]$Hex) {
    [Drawing.ColorTranslator]::FromHtml($Hex)
}

function New-RoundedRect([single]$X, [single]$Y, [single]$Width, [single]$Height, [single]$Radius) {
    $path = New-Object Drawing.Drawing2D.GraphicsPath
    $diameter = $Radius * 2
    $path.AddArc($X, $Y, $diameter, $diameter, 180, 90)
    $path.AddArc($X + $Width - $diameter, $Y, $diameter, $diameter, 270, 90)
    $path.AddArc($X + $Width - $diameter, $Y + $Height - $diameter, $diameter, $diameter, 0, 90)
    $path.AddArc($X, $Y + $Height - $diameter, $diameter, $diameter, 90, 90)
    $path.CloseFigure()
    return $path
}

function Fill-RoundedRect($Graphics, [string]$Color, [single]$X, [single]$Y, [single]$Width, [single]$Height, [single]$Radius) {
    $path = New-RoundedRect $X $Y $Width $Height $Radius
    $brush = New-Object Drawing.SolidBrush (Get-Color $Color)
    try { $Graphics.FillPath($brush, $path) }
    finally { $brush.Dispose(); $path.Dispose() }
}

function Draw-Text($Graphics, [string]$Text, [single]$Size, [single]$X, [single]$Y) {
    $font = New-Object Drawing.Font('Segoe UI', $Size, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
    $brush = New-Object Drawing.SolidBrush (Get-Color '#1B1B1F')
    try { $Graphics.DrawString($Text, $font, $brush, $X, $Y, [Drawing.StringFormat]::GenericTypographic) }
    finally { $font.Dispose(); $brush.Dispose() }
}

function Draw-Note($Graphics, [single]$X, [single]$Y, [single]$Angle, [string]$Paper, [string]$Bar) {
    $state = $Graphics.Save()
    try {
        $Graphics.TranslateTransform($X, $Y)
        $Graphics.RotateTransform($Angle)
        Fill-RoundedRect $Graphics '#DAE0EF' 2 4 108 65 5
        Fill-RoundedRect $Graphics $Paper 0 0 108 65 5
        Fill-RoundedRect $Graphics $Bar 0 0 108 12 5
        Fill-RoundedRect $Graphics '#7B8090' 13 27 63 3 1.5
        Fill-RoundedRect $Graphics '#A9ADBA' 13 37 79 3 1.5
        Fill-RoundedRect $Graphics '#A9ADBA' 13 47 46 3 1.5
    } finally { $Graphics.Restore($state) }
}

function Save-Artwork([string]$Name, [int]$Width, [int]$Height, [scriptblock]$Draw) {
    # Author at NSIS's logical size, then emit a 2x opaque 24-bit BMP for high DPI.
    # MUI's FitControl scales this inside the native image control without overlapping text.
    $scale = 4
    $density = 2
    $canvas = [Drawing.Bitmap]::new($Width * $scale, $Height * $scale)
    $graphics = [Drawing.Graphics]::FromImage($canvas)
    $bitmap = $null
    $output = $null
    try {
        $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $graphics.Clear([Drawing.Color]::White)
        $graphics.ScaleTransform($scale, $scale)
        & $Draw $graphics
        $bitmap = [Drawing.Bitmap]::new($Width * $density, $Height * $density, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $output = [Drawing.Graphics]::FromImage($bitmap)
        $output.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $output.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $output.DrawImage($canvas, 0, 0, $bitmap.Width, $bitmap.Height)
        $bitmap.Save((Join-Path $OutputDirectory "$Name.bmp"), [Drawing.Imaging.ImageFormat]::Bmp)
        Write-Output "$Name.bmp ($($bitmap.Width) x $($bitmap.Height), 24-bit)"
    } finally {
        if ($output) { $output.Dispose() }
        if ($bitmap) { $bitmap.Dispose() }
        $graphics.Dispose()
        $canvas.Dispose()
    }
}

$icon = [Drawing.Image]::FromFile((Join-Path $root 'src-tauri/icons/icon.png'))
try {
    Save-Artwork 'installer-sidebar' 164 314 {
        param($g)
        $g.Clear((Get-Color '#F3F6FF'))
        # Use only the product name in the bitmap; all prose is native/localized.
        Draw-Text $g 'PebbleNote' 19 18 24
        Fill-RoundedRect $g '#2058D4' 19 54 30 3 1.5
        Fill-RoundedRect $g '#FFC2DD' 53 54 14 3 1.5
        Fill-RoundedRect $g '#BFE8B6' 71 54 14 3 1.5
        $g.DrawImage($icon, 27, 82, 110, 110)
        Draw-Note $g 33 212 7 '#FFE4F0' '#FFC2DD'
        Draw-Note $g 20 224 -6 '#E3EFFF' '#B9D4FF'
        Draw-Note $g 28 231 0 '#FFF7D1' '#FDE98B'
    }
    Save-Artwork 'installer-header' 150 57 {
        param($g)
        $g.DrawImage($icon, 7, 10, 36, 36)
        Draw-Text $g 'PebbleNote' 14 49 14
        Fill-RoundedRect $g '#FDE98B' 50 35 26 3 1.5
        Fill-RoundedRect $g '#FFC2DD' 80 35 26 3 1.5
        Fill-RoundedRect $g '#B9D4FF' 110 35 26 3 1.5
    }
} finally { $icon.Dispose() }
