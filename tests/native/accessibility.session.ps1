param([string]$OutputPath = 'docs/evidence/ar12-native-session-state.json')
# Read-only session metadata. Never switches/unlocks a desktop or injects input.
$ErrorActionPreference = 'Stop'
if (-not ('Ar12WtsReadOnly' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Ar12WtsReadOnly {
  [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
  public static int[] Query(int session, int infoClass) {
    IntPtr buffer; int bytes;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, session, infoClass, out buffer, out bytes))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    try {
      if (infoClass == 16 && bytes >= 2) return new[]{(int)(ushort)Marshal.ReadInt16(buffer)};
      if (infoClass == 8 && bytes >= 4) return new[]{Marshal.ReadInt32(buffer)};
      // WTSINFOEXW: DWORD Level followed by its 8-byte-aligned level-1 union.
      // Read only session ID/state/flags, never user/domain/client information.
      if (infoClass == 25 && IntPtr.Size == 8 && bytes >= 20 && Marshal.ReadInt32(buffer) == 1) {
        int id = Marshal.ReadInt32(buffer,8);
        if (id != session) throw new InvalidOperationException("Unexpected WTSINFOEX session layout");
        return new[]{id,Marshal.ReadInt32(buffer,12),Marshal.ReadInt32(buffer,16)};
      }
      throw new InvalidOperationException("Unexpected WTS information layout");
    } finally { WTSFreeMemory(buffer); }
  }
}
'@
}
$nativeSessionId = (Get-Process -Id $PID).SessionId
$nativeConnect = [Ar12WtsReadOnly]::Query($nativeSessionId,8)[0]
$nativeProtocol = [Ar12WtsReadOnly]::Query($nativeSessionId,16)[0]
$nativeExtended = [Ar12WtsReadOnly]::Query($nativeSessionId,25)
$nativeStates = @('Active','Connected','ConnectQuery','Shadow','Disconnected','Idle','Listen','Reset','Down','Init')
$nativeReport = [ordered]@{
  at=(Get-Date).ToUniversalTime().ToString('o'); sessionId=$nativeSessionId
  connectState=$nativeConnect; connectStateName=$nativeStates[$nativeConnect]
  protocol=$nativeProtocol; protocolName=$(if($nativeProtocol -eq 0){'Console'}elseif($nativeProtocol -eq 2){'RDP'}else{'Other'})
  extendedSessionId=$nativeExtended[0]; extendedConnectState=$nativeExtended[1]
  sessionFlags=$nativeExtended[2]; locked=$($nativeExtended[2] -eq 0); unlocked=$($nativeExtended[2] -eq 1)
  logonUi=@(Get-Process LogonUI -ErrorAction SilentlyContinue | Select-Object Id,SessionId)
  lockApp=@(Get-Process LockApp -ErrorAction SilentlyContinue | Select-Object Id,SessionId)
  oskBinaryPresent=(Test-Path -LiteralPath "$env:WINDIR\System32\osk.exe")
  oskRunning=@(Get-Process osk -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  source='WTSQuerySessionInformationW: WTSConnectState, WTSClientProtocolType, WTSSessionInfoEx; Windows 10 flags 0=locked, 1=unlocked.'
  documentation='https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ns-wtsapi32-wtsinfoex_level1_w'
}
$nativeJson=$nativeReport | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputPath),$nativeJson,[Text.UTF8Encoding]::new($false))
$nativeJson
