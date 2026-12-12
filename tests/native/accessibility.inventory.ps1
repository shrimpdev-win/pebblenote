param(
  [string]$OutputPath = "docs/evidence/ar12-native-environment.json"
)

# Read-only OS inventory. Does not change input methods, accessibility, DPI, or app data.
$ErrorActionPreference = "Stop"
$nativeLanguages = @(foreach ($entry in (Get-WinUserLanguageList)) {
  [ordered]@{ languageTag = $entry.LanguageTag; englishName = $entry.EnglishName; inputMethodTips = @($entry.InputMethodTips); spellchecking = $entry.Spellchecking; handwriting = $entry.Handwriting }
})
$nativeHighContrast = Get-ItemProperty 'HKCU:\Control Panel\Accessibility\HighContrast'
$nativeDesktop = Get-ItemProperty 'HKCU:\Control Panel\Desktop'
$nativePersonalize = Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Themes\Personalize' -ErrorAction SilentlyContinue
$nativeTheme = Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Themes' -ErrorAction SilentlyContinue
$nativeHasher = [Security.Cryptography.SHA256]::Create()
try {
  $nativeThemeHash = [BitConverter]::ToString($nativeHasher.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$nativeTheme.CurrentTheme))).Replace('-','').ToLowerInvariant()
  $nativeWallpaperHash = [BitConverter]::ToString($nativeHasher.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$nativeDesktop.Wallpaper))).Replace('-','').ToLowerInvariant()
} finally { $nativeHasher.Dispose() }
$nativeOs = Get-CimInstance Win32_OperatingSystem
$nativeImeDirectories = @(Get-ChildItem "$env:WINDIR\System32\InputMethod" -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
$nativeImeFiles = @(foreach ($language in @('KOR', 'JPN', 'CHS', 'CHT')) {
  $directory = Join-Path "$env:WINDIR\System32\InputMethod" $language
  [ordered]@{ language = $language; directoryExists = (Test-Path -LiteralPath $directory); fileNames = @(Get-ChildItem -LiteralPath $directory -File -Recurse -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name | Sort-Object -Unique) }
})
$nativeLegacyImeFiles = @(foreach ($language in @('IMEKR', 'IMEJP', 'IMETC')) {
  $directory = Join-Path "$env:WINDIR\System32\IME" $language
  [ordered]@{ language = $language; directoryExists = (Test-Path -LiteralPath $directory); fileNames = @(Get-ChildItem -LiteralPath $directory -File -Recurse -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name | Sort-Object -Unique) }
})
$nativeBasicPackages = @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\Packages' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match 'LanguageFeatures-Basic-(ko-kr|ja-jp|zh-cn|zh-tw)' } | ForEach-Object {
  $package = Get-ItemProperty $_.PSPath
  [ordered]@{ name = $_.PSChildName; currentState = $package.CurrentState }
})
$nativeMonitors = @(Get-ChildItem 'HKCU:\Control Panel\Desktop\PerMonitorSettings' -ErrorAction SilentlyContinue | ForEach-Object {
  $dpi = Get-ItemProperty $_.PSPath
  [ordered]@{ relativeDpiValue = $dpi.DpiValue }
})
$nativeReaders = @(Get-Process Narrator,nvda,jfw,ZoomText -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessName)
Add-Type -AssemblyName System.Windows.Forms
if (-not ('Ar12NativeDisplay' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Ar12NativeDisplay {
  [DllImport("user32.dll")]
  private static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")]
  private static extern int QueryDisplayConfig(uint flags, ref uint paths, IntPtr pathArray, ref uint modes, IntPtr modeArray, IntPtr topology);
  public static uint ActivePathCount() {
    for (int attempt = 0; attempt < 3; attempt++) {
      uint paths, modes;
      int result = GetDisplayConfigBufferSizes(2, out paths, out modes); // QDC_ONLY_ACTIVE_PATHS
      if (result != 0) throw new InvalidOperationException("GetDisplayConfigBufferSizes=" + result);
      IntPtr pathArray = Marshal.AllocHGlobal(checked((int)paths * 72));
      IntPtr modeArray = Marshal.AllocHGlobal(checked((int)modes * 64));
      try {
        result = QueryDisplayConfig(2, ref paths, pathArray, ref modes, modeArray, IntPtr.Zero);
        if (result == 0) return paths;
        if (result != 122) throw new InvalidOperationException("QueryDisplayConfig=" + result);
      } finally { Marshal.FreeHGlobal(pathArray); Marshal.FreeHGlobal(modeArray); }
    }
    throw new InvalidOperationException("Active display topology changed during all three reads");
  }
}
'@
}
$nativeScreens = @(foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  [ordered]@{ deviceName=$screen.DeviceName; primary=$screen.Primary;
    bounds=[ordered]@{ x=$screen.Bounds.X; y=$screen.Bounds.Y; width=$screen.Bounds.Width; height=$screen.Bounds.Height };
    workArea=[ordered]@{ x=$screen.WorkingArea.X; y=$screen.WorkingArea.Y; width=$screen.WorkingArea.Width; height=$screen.WorkingArea.Height } }
})
$nativeDisplayQueryError = $null
$nativeActivePaths = $null
try { $nativeActivePaths = [Ar12NativeDisplay]::ActivePathCount() } catch { $nativeDisplayQueryError = $_.Exception.Message }
$nativeReport = [ordered]@{
  capturedAt = (Get-Date).ToUniversalTime().ToString('o')
  os = [ordered]@{ caption = $nativeOs.Caption; version = $nativeOs.Version; build = $nativeOs.BuildNumber }
  languages = $nativeLanguages
  inputMethodDirectories = $nativeImeDirectories
  inputMethodFiles = $nativeImeFiles
  legacyImeFiles = $nativeLegacyImeFiles
  basicLanguagePackages = $nativeBasicPackages
  highContrast = [ordered]@{ flags = $nativeHighContrast.Flags; enabled = (([int]$nativeHighContrast.Flags -band 1) -ne 0); scheme = $nativeHighContrast.'High Contrast Scheme' }
  visualPreferences = [ordered]@{ appsUseLightTheme=$nativePersonalize.AppsUseLightTheme; systemUsesLightTheme=$nativePersonalize.SystemUsesLightTheme; colorPrevalence=$nativePersonalize.ColorPrevalence; themePathHash=$nativeThemeHash; wallpaperPathHash=$nativeWallpaperHash; note='Path hashes verify restoration without recording personal wallpaper/theme paths.' }
  dpi = [ordered]@{ logPixels = $nativeDesktop.LogPixels; win8DpiScaling = $nativeDesktop.Win8DpiScaling; desktopDpiOverride = $nativeDesktop.DesktopDPIOverride; perMonitor = $nativeMonitors; note = 'Registry inventory only; effective per-window DPI must be verified on the native validation window.' }
  displays = [ordered]@{ activePathCount=$nativeActivePaths; activeDesktopScreenCount=$nativeScreens.Count; screens=$nativeScreens; queryError=$nativeDisplayQueryError; source='QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS), not installed/connected device inventory; desktop rectangles from Screen.AllScreens (may be DPI virtualized).' }
  screenReaders = [ordered]@{ running = $nativeReaders; narratorBinaryPresent = (Test-Path -LiteralPath "$env:WINDIR\System32\Narrator.exe") }
  limitations = @('A registered keyboard layout is not proof that its IME is installed or selectable.', 'File presence is not proof of a successful native composition.', 'No synthetic KeyboardEvent is accepted as native IME evidence.')
}
$nativeJson = $nativeReport | ConvertTo-Json -Depth 8
$nativeAbsoluteOutput = [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $OutputPath))
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($nativeAbsoluteOutput)) | Out-Null
[IO.File]::WriteAllText($nativeAbsoluteOutput, $nativeJson + "`n", [Text.UTF8Encoding]::new($false))
([pscustomobject]$nativeReport) | Select-Object os,languages,highContrast,visualPreferences,dpi,displays,screenReaders | ConvertTo-Json -Depth 6
