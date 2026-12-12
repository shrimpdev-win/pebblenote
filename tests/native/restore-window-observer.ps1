param([Parameter(Mandatory=$true)][string]$ProfileRoot)
$ErrorActionPreference = 'Stop'
$profilePath = [IO.Path]::GetFullPath($ProfileRoot)
if ([IO.File]::ReadAllText((Join-Path $profilePath '.pebblenote-validation')) -cne "PebbleNote native validation`n") { throw 'Exact synthetic profile marker required' }
$controlPath = Join-Path $profilePath 'window-observer-control.txt'
$outputPath = Join-Path $profilePath 'window-observer.jsonl'
if (-not [IO.File]::Exists($controlPath) -or [IO.File]::Exists($outputPath)) { throw 'New observer output and pre-created control file required' }

# Read-only Win32 observation. No activation, input, window text or clipboard APIs.
# The harness supplies numeric HWNDs from the owned app's validation status.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class RestoreWindowObserver {
    delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr hwnd; public uint msg; public UIntPtr wParam; public IntPtr lParam; public uint time; public Point point; public uint extra; }
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc callback, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW", SetLastError=true)] static extern IntPtr GetWindowLongPtr64(IntPtr hwnd, int index);
    [DllImport("user32.dll", EntryPoint="GetWindowLongW", SetLastError=true)] static extern int GetWindowLong32(IntPtr hwnd, int index);
    [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
    [DllImport("user32.dll")] static extern bool PeekMessage(out Message msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref Message msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Message msg);
    static StreamWriter output;
    static uint ownedPid;
    static long sequence;
    static string Bool(bool value) { return value ? "true" : "false"; }
    static uint Pid(IntPtr hwnd) { uint pid; GetWindowThreadProcessId(hwnd, out pid); return pid; }
    static void Write(string kind, string fields) {
        string line = "{\"event\":\"" + kind + "\",\"sequence\":" + (++sequence) + ",\"epochMs\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + fields + "}";
        output.WriteLine(line); output.Flush();
        Console.WriteLine(line); Console.Out.Flush();
    }
    static string Foreground(IntPtr hwnd) {
        uint pid = Pid(hwnd);
        return ",\"hwnd\":" + hwnd.ToInt64() + ",\"pid\":" + pid + ",\"owned\":" + Bool(ownedPid != 0 && pid == ownedPid);
    }
    static void OnEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        // Numeric metadata only. Do not resolve titles, executable names or UI content.
        IntPtr current = GetForegroundWindow(); uint currentPid = Pid(current);
        Write("foreground", Foreground(hwnd) + ",\"eventTickMs\":" + time
            + ",\"currentHwnd\":" + current.ToInt64() + ",\"currentPid\":" + currentPid
            + ",\"currentOwned\":" + Bool(ownedPid != 0 && currentPid == ownedPid));
    }
    static void Snapshot(string id, string handles) {
        var expected = new HashSet<long>();
        foreach (string value in handles.Split(',')) expected.Add(long.Parse(value, CultureInfo.InvariantCulture));
        var rows = new List<string>();
        foreach (long value in expected) {
            IntPtr hwnd = new IntPtr(value);
            uint beforePid = Pid(hwnd);
            bool validBefore = IsWindow(hwnd) && beforePid == ownedPid;
            SetLastError(0);
            long style = IntPtr.Size == 8 ? GetWindowLongPtr64(hwnd, -20).ToInt64() : GetWindowLong32(hwnd, -20);
            int styleError = Marshal.GetLastWin32Error();
            var above = new List<long>();
            var visited = new HashSet<long>();
            bool bounded = true;
            IntPtr current = GetWindow(hwnd, 3); // GW_HWNDPREV: immediately above in native z order.
            while (current != IntPtr.Zero) {
                long key = current.ToInt64();
                if (!visited.Add(key) || visited.Count > 8192) { bounded = false; break; }
                if (expected.Contains(key) && Pid(current) == ownedPid) above.Add(key);
                current = GetWindow(current, 3);
            }
            bool validAfter = IsWindow(hwnd) && Pid(hwnd) == ownedPid;
            rows.Add("{\"hwnd\":" + value + ",\"pid\":" + beforePid + ",\"owned\":" + Bool(beforePid == ownedPid)
                + ",\"visible\":" + Bool(IsWindowVisible(hwnd)) + ",\"topmost\":" + Bool((style & 8) != 0)
                + ",\"exStyle\":" + style + ",\"enabled\":" + Bool(IsWindowEnabled(hwnd))
                + ",\"styleError\":" + styleError + ",\"validBefore\":" + Bool(validBefore) + ",\"validAfter\":" + Bool(validAfter)
                + ",\"bounded\":" + Bool(bounded) + ",\"ownedAbove\":[" + string.Join(",", above) + "]}");
        }
        IntPtr foreground = GetForegroundWindow();
        Write("snapshot", ",\"request\":" + long.Parse(id, CultureInfo.InvariantCulture) + ",\"ownedPid\":" + ownedPid
            + ",\"foregroundHwnd\":" + foreground.ToInt64() + ",\"foregroundPid\":" + Pid(foreground)
            + ",\"windows\":[" + string.Join(",", rows) + "]");
    }
    public static void Run(string controlPath, string outputPath) {
        using (output = new StreamWriter(new FileStream(outputPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read), new UTF8Encoding(false))) {
            WinEventProc callback = OnEvent;
            GCHandle callbackRoot = GCHandle.Alloc(callback);
            IntPtr hook = SetWinEventHook(3, 3, IntPtr.Zero, callback, 0, 0, 2); // FOREGROUND, OUTOFCONTEXT | SKIPOWNPROCESS
            if (hook == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            var watch = Stopwatch.StartNew();
            int consumed = 0;
            bool stopping = false;
            try {
                Write("ready", Foreground(GetForegroundWindow()));
                while (!stopping && watch.ElapsedMilliseconds < 180000) {
                    Message message;
                    while (PeekMessage(out message, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref message); DispatchMessage(ref message); }
                    string control;
                    using (var stream = new FileStream(controlPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                    using (var reader = new StreamReader(stream)) control = reader.ReadToEnd();
                    int end;
                    while ((end = control.IndexOf('\n', consumed)) >= 0) {
                        string line = control.Substring(consumed, end - consumed).Trim(); consumed = end + 1;
                        string[] parts = line.Split(' ');
                        if (parts[0] == "PID" && parts.Length == 2) {
                            uint candidate = uint.Parse(parts[1], CultureInfo.InvariantCulture);
                            if (ownedPid != 0 || candidate == 0) throw new InvalidOperationException("Owned PID can be set exactly once");
                            ownedPid = candidate; Write("owned_pid", ",\"pid\":" + ownedPid);
                        } else if (parts[0] == "SNAPSHOT" && parts.Length == 3 && ownedPid != 0) Snapshot(parts[1], parts[2]);
                        else if (parts[0] == "STOP" && parts.Length == 1) stopping = true;
                        else throw new InvalidOperationException("Invalid observer command");
                    }
                    Thread.Sleep(10);
                }
                // Pump queued out-of-context events before reporting the final foreground.
                Message last;
                while (PeekMessage(out last, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref last); DispatchMessage(ref last); }
                Write("stopped", Foreground(GetForegroundWindow()) + ",\"requested\":" + Bool(stopping));
            } finally {
                bool removed = UnhookWinEvent(hook);
                callbackRoot.Free();
                if (!removed) throw new InvalidOperationException("UnhookWinEvent failed");
            }
        }
    }
}
'@
[RestoreWindowObserver]::Run($controlPath, $outputPath)
