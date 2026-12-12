param(
  [Parameter(Mandatory=$true)][int]$OwnedPid,
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$ExeSha256,
  [Parameter(Mandatory=$true)][string]$ProfileRoot,
  [Parameter(Mandatory=$true)][ValidateSet('Inspect','Cancel','Accept')][string]$Action,
  [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
# Only a runner-verified validation process; never search the desktop UIA tree.
if ((Get-Content -LiteralPath (Join-Path $ProfileRoot '.pebblenote-validation') -Raw) -cne "PebbleNote native validation`n") { throw 'Validation marker mismatch' }
$expectedExe = (Resolve-Path -LiteralPath $Exe).Path
if ((Get-FileHash -LiteralPath $expectedExe -Algorithm SHA256).Hash -ine $ExeSha256) { throw 'Validation binary changed' }
$owned = Get-Process -Id $OwnedPid
if ($owned.Path -ine $expectedExe) { throw 'PID executable mismatch' }
$started = $owned.StartTime.ToUniversalTime().Ticks
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class RestoreWindows {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr unused);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr unused);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, UIntPtr wparam, IntPtr lparam, uint flags, uint timeout, out UIntPtr result);
  public static bool ClickTaskButton(IntPtr hwnd, int id) {
    UIntPtr result;
    return SendMessageTimeout(hwnd, 0x0400 + 102, (UIntPtr)(uint)id, IntPtr.Zero, 2, 5000, out result) != IntPtr.Zero;
  }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
  public static IntPtr[] Dialogs(int owner) {
    var result = new List<IntPtr>();
    EnumWindows((hwnd, unused) => {
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid == owner && IsWindowVisible(hwnd)) {
        var name = new StringBuilder(256); GetClassName(hwnd, name, name.Capacity);
        if (name.ToString() == "#32770") result.Add(hwnd);
      }
      return true;
    }, IntPtr.Zero);
    return result.ToArray();
  }
}
'@
$expectedText = 'This backup references 1 missing images. They will not display after restoration. Continue?'
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
do {
  $current = Get-Process -Id $OwnedPid
  if ($current.Path -ine $expectedExe -or $current.StartTime.ToUniversalTime().Ticks -ne $started) { throw 'Owned process identity changed' }
  $matches = @()
  foreach ($handle in [RestoreWindows]::Dialogs($OwnedPid)) {
    $dialog = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($dialog.Current.ProcessId -ne $OwnedPid) { throw 'Dialog belongs to another process' }
    $elements = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    $rows = @($elements | ForEach-Object { @{ name=$_.Current.Name; automationId=$_.Current.AutomationId; controlId=[RestoreWindows]::GetDlgCtrlID([IntPtr]$_.Current.NativeWindowHandle); type=$_.Current.ControlType.ProgrammaticName; enabled=$_.Current.IsEnabled; patterns=@($_.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) } })
    if (@($rows | Where-Object { $_.name -ceq $expectedText }).Count -eq 1) {
      $matches += @{ handle=$handle; dialog=$dialog; elements=$elements; rows=$rows }
    }
  }
  if ($matches.Count -gt 1) { throw 'Ambiguous restoration confirmation' }
  if ($matches.Count -eq 1) {
    $match = $matches[0]
    $evidence = @{ pid=$OwnedPid; processStartTicks=$started; hwnd=$match.handle.ToInt64(); title=$match.dialog.Current.Name; message=$expectedText; controls=$match.rows; action=$Action; invoked=$false }
    if ($Action -ne 'Inspect') {
      $buttonId = if ($Action -eq 'Accept') { '1' } else { '2' }
      # The observed Windows TaskDialog exposes DirectUI command buttons as Pane,
      # with CommandButton_1/2 IDs and no InvokePattern on this Windows build.
      $buttons = @($match.elements | Where-Object { $_.Current.AutomationId -ceq "CommandButton_$buttonId" })
      if ($buttons.Count -ne 1 -or !$buttons[0].Current.IsEnabled) { throw "Expected one enabled dialog button $buttonId" }
      $current = Get-Process -Id $OwnedPid
      [uint32]$windowPid = 0
      [void][RestoreWindows]::GetWindowThreadProcessId($match.handle, [ref]$windowPid)
      if ($current.Path -ine $expectedExe -or $current.StartTime.ToUniversalTime().Ticks -ne $started -or $windowPid -ne $OwnedPid -or ![RestoreWindows]::IsWindowVisible($match.handle)) { throw 'Dialog identity changed before invoke' }
      $evidence.button = @{ name=$buttons[0].Current.Name; automationId=$buttons[0].Current.AutomationId }
      # TDM_CLICK_BUTTON follows the actual TaskDialog button callback and return
      # path. This does not replace the product confirmation or inject IPC results.
      if (![RestoreWindows]::ClickTaskButton($match.handle, [int]$buttonId)) { throw 'TaskDialog button message failed or timed out' }
      $evidence.method = 'TDM_CLICK_BUTTON after PID/HWND/UIA message and control verification'
      $evidence.invoked = $true
    }
    $evidence | ConvertTo-Json -Depth 8 -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)
throw 'Expected owned missing-image confirmation did not appear'
