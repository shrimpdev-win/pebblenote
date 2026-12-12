param(
  [Parameter(Mandatory=$true)][int]$ValidationPid,
  [Parameter(Mandatory=$true)][string]$ExpectedExe,
  [Parameter(Mandatory=$true)][string]$OutputPath
)
# Read-only keyboard-layout/foreground metadata; never activates or changes input.
$ErrorActionPreference='Stop'
$nativeProcess=Get-Process -Id $ValidationPid
if ([IO.Path]::GetFullPath($nativeProcess.Path) -ine [IO.Path]::GetFullPath($ExpectedExe)) { throw 'Unexpected validation executable' }
if (-not ('Ar12ReadOnlyKeyboard' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Ar12ReadOnlyKeyboard {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
 [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
}
'@
}
$nativeOwner=[uint32]0
$nativeThread=[Ar12ReadOnlyKeyboard]::GetWindowThreadProcessId($nativeProcess.MainWindowHandle,[ref]$nativeOwner)
if ($nativeOwner -ne $ValidationPid) { throw 'Validation process has no matching main-window metadata' }
$nativeForegroundOwner=[uint32]0
$nativeForegroundThread=[Ar12ReadOnlyKeyboard]::GetWindowThreadProcessId([Ar12ReadOnlyKeyboard]::GetForegroundWindow(),[ref]$nativeForegroundOwner)
$nativeReport=[ordered]@{
  at=(Get-Date).ToUniversalTime().ToString('o'); validationPid=$nativeOwner; thread=$nativeThread
  keyboardLayoutHex=([Ar12ReadOnlyKeyboard]::GetKeyboardLayout($nativeThread).ToInt64().ToString('X'))
  foregroundPid=$nativeForegroundOwner; foregroundThread=$nativeForegroundThread
  scope='Read-only GetKeyboardLayout and window/thread ownership; no input-mode change, activation, key injection, or clipboard access.'
  limitation='A layout identifier alone does not prove conversion mode or native composition.'
}
$nativeJson=$nativeReport | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputPath),$nativeJson,[Text.UTF8Encoding]::new($false))
$nativeJson
