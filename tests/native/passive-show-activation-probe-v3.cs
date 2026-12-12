// Owned Win32 experiment/sentinel. It does not load or patch PebbleNote/Tao/WebView2.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PassiveShowActivationProbeV3 {
    delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
    delegate IntPtr HookProc(int code, IntPtr wp, IntPtr lp);
    delegate IntPtr SubclassProc(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp, UIntPtr id, UIntPtr data);
    delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct WindowClass {
        public uint size, style; public IntPtr proc; public int classExtra, windowExtra;
        public IntPtr instance, icon, cursor, background, menu; public string name; public IntPtr smallIcon;
    }
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Message { public IntPtr hwnd; public uint msg; public UIntPtr wp; public IntPtr lp; public uint time; public Point point; public uint extra; }
    [StructLayout(LayoutKind.Sequential)] struct Styles { public uint oldStyle, newStyle; }
    [StructLayout(LayoutKind.Sequential)] struct WindowPosition { public IntPtr hwnd, after; public int x, y, width, height; public uint flags; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern ushort RegisterClassEx(ref WindowClass value);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateWindowEx(uint ex, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetFocus();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW", SetLastError=true)] static extern IntPtr GetLong(IntPtr hwnd, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW", SetLastError=true)] static extern IntPtr SetLong(IntPtr hwnd, int index, IntPtr value);
    [DllImport("user32.dll", SetLastError=true)] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWindowsHookEx(int kind, HookProc proc, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern bool PeekMessage(out Message msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref Message msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Message msg);
    [DllImport("comctl32.dll", SetLastError=true)] static extern bool SetWindowSubclass(IntPtr hwnd, SubclassProc proc, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll", SetLastError=true)] static extern bool RemoveWindowSubclass(IntPtr hwnd, SubclassProc proc, UIntPtr id);
    [DllImport("comctl32.dll")] static extern IntPtr DefSubclassProc(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern IntPtr GetActiveWindow();
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint RegisterWindowMessage(string name);
    [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wp, IntPtr lp);
    static uint deferredMessage;
    static long activationSequence;
    static bool IsActivation(uint message) { return message == 6 || message == 7 || message == 8 || message == 28 || message == 0x86; }
    static string LocalState() { return ",\"activeHwnd\":" + GetActiveWindow().ToInt64() + ",\"focusHwnd\":" + GetFocus().ToInt64(); }
    static IntPtr ActivationObserver(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp, UIntPtr id, UIntPtr data) {
        if (msg == deferredMessage) {
            Write("post_activation_query", ",\"hwnd\":" + hwnd.ToInt64() + ",\"activationId\":" + wp.ToInt64() + ",\"sourceMessage\":" + lp.ToInt64() + LocalState() + Foreground());
            return IntPtr.Zero;
        }
        long activationId = IsActivation(msg) ? ++activationSequence : 0;
        if (activationId != 0) Write("subclass_activation", ",\"hwnd\":" + hwnd.ToInt64() + ",\"activationId\":" + activationId + ",\"message\":" + msg + ",\"wparam\":" + wp.ToInt64() + ",\"lparam\":" + lp.ToInt64() + LocalState() + Foreground());
        IntPtr result = DefSubclassProc(hwnd, msg, wp, lp);
        if (activationId != 0) {
            bool posted = PostMessage(hwnd, deferredMessage, new IntPtr(activationId), new IntPtr(msg));
            Write("post_activation_enqueued", ",\"activationId\":" + activationId + ",\"sourceMessage\":" + msg + ",\"succeeded\":" + B(posted) + ",\"error\":" + (posted ? 0 : Marshal.GetLastWin32Error()) + LocalState() + Foreground());
        }
        return result;
    }
    const uint BaseStyle = 0x04CF0000, BaseExStyle = 0x110, NoActivate = 0x08000000;
    const uint FrameNoActivate = 0x37; // NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED
    static StreamWriter writer;
    static string role, mode;
    static IntPtr ownWindow, cbtHook;
    static bool guarding;
    static long sequence;
    static uint Pid(IntPtr hwnd) { uint pid; GetWindowThreadProcessId(hwnd, out pid); return pid; }
    static string B(bool value) { return value ? "true" : "false"; }
    static void Write(string evt, string data) {
        string line = "{\"event\":\"" + evt + "\",\"role\":\"" + role + "\",\"mode\":\"" + mode + "\",\"sequence\":" + (++sequence)
            + ",\"epochMs\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + ",\"qpcTicks\":" + Stopwatch.GetTimestamp() + ",\"qpcFrequency\":" + Stopwatch.Frequency + data + "}";
        writer.WriteLine(line); writer.Flush(); Console.WriteLine(line); Console.Out.Flush();
    }
    static string Foreground() {
        IntPtr fg = GetForegroundWindow();
        return ",\"foregroundHwnd\":" + fg.ToInt64() + ",\"foregroundPid\":" + Pid(fg);
    }
    static void Snapshot(string phase) {
        Write("snapshot", ",\"phase\":\"" + phase + "\",\"hwnd\":" + ownWindow.ToInt64() + ",\"pid\":" + Process.GetCurrentProcess().Id
            + ",\"visible\":" + B(IsWindowVisible(ownWindow)) + ",\"enabled\":" + B(IsWindowEnabled(ownWindow))
            + ",\"style\":" + GetLong(ownWindow, -16).ToInt64() + ",\"exStyle\":" + GetLong(ownWindow, -20).ToInt64() + LocalState() + Foreground());
    }
    static IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp) {
        if (msg == 6 || msg == 7 || msg == 8 || msg == 28) Write("window_activation_message", ",\"hwnd\":" + hwnd.ToInt64() + ",\"message\":" + msg + ",\"wparam\":" + wp.ToInt64() + ",\"lparam\":" + lp.ToInt64() + Foreground());
        return DefWindowProc(hwnd, msg, wp, lp);
    }
    static IntPtr Veto(int code, IntPtr wp, IntPtr lp) {
        if (code == 5 && wp == ownWindow) { Write("activation_veto", ",\"hwnd\":" + wp.ToInt64() + Foreground()); return new IntPtr(1); }
        return CallNextHookEx(cbtHook, code, wp, lp);
    }
    static IntPtr Subclass(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp, UIntPtr id, UIntPtr data) {
        IntPtr result = DefSubclassProc(hwnd, msg, wp, lp);
        if (guarding && hwnd == ownWindow && mode == "style" && msg == 0x7c && wp.ToInt64() == -20) {
            Styles value = (Styles)Marshal.PtrToStructure(lp, typeof(Styles));
            uint proposed = value.newStyle; value.newStyle |= NoActivate; Marshal.StructureToPtr(value, lp, false);
            Write("style_guard", ",\"proposedExStyle\":" + proposed + ",\"appliedExStyle\":" + value.newStyle);
        }
        if (guarding && hwnd == ownWindow && mode == "windowpos" && msg == 0x46) {
            WindowPosition value = (WindowPosition)Marshal.PtrToStructure(lp, typeof(WindowPosition));
            uint proposed = value.flags; value.flags |= 0x10; Marshal.StructureToPtr(value, lp, false);
            Write("windowpos_guard", ",\"proposedFlags\":" + proposed + ",\"requestedFlags\":" + value.flags);
        }
        return result;
    }
    static void ForegroundEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        Write("foreground_event", ",\"eventHwnd\":" + hwnd.ToInt64() + ",\"eventPid\":" + Pid(hwnd) + ",\"eventTickMs\":" + time + Foreground());
    }
    static void Pump(int duration) {
        var timer = Stopwatch.StartNew();
        do {
            Message msg; while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
            Thread.Sleep(2);
        } while (timer.ElapsedMilliseconds < duration);
    }
    static void SetStyle(int index, long value) {
        SetLastError(0); IntPtr prior = SetLong(ownWindow, index, new IntPtr(value)); int error = Marshal.GetLastWin32Error();
        if (prior == IntPtr.Zero && error != 0) throw new System.ComponentModel.Win32Exception(error);
    }
    static void Frame() { if (!SetWindowPos(ownWindow, IntPtr.Zero, 0, 0, 0, 0, FrameNoActivate)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    static void Experiment(long sentinel, HookProc hook, SubclassProc subclass) {
        if (GetForegroundWindow().ToInt64() != sentinel) throw new InvalidOperationException("Sentinel not foreground; experiment not exercised");
        Snapshot("before");
        long originalExStyle = GetLong(ownWindow, -20).ToInt64();
        bool installed = false;
        try {
            if (mode == "cbt") {
                cbtHook = SetWindowsHookEx(5, hook, IntPtr.Zero, GetCurrentThreadId());
                if (cbtHook == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            } else if (mode == "style" || mode == "windowpos") {
                if (!SetWindowSubclass(ownWindow, subclass, new UIntPtr(20261107), UIntPtr.Zero)) throw new InvalidOperationException("SetWindowSubclass failed");
                installed = guarding = true;
            }
            if (mode == "style") SetStyle(-20, originalExStyle | NoActivate);
            // The relevant installed Tao apply_diff sequence, reproduced without Tao:
            // rewrite both cached styles (old hidden => omit WS_VISIBLE), refresh
            // frame without activation, then ShowWindow(SW_SHOW).
            SetStyle(-16, BaseStyle); SetStyle(-20, BaseExStyle); Frame();
            Snapshot("after_style_rewrite");
            ShowWindow(ownWindow, 5);
            Snapshot("immediately_after_show"); Pump(150); Snapshot("after_show_settled");
        } finally {
            guarding = false;
            if (installed && !RemoveWindowSubclass(ownWindow, subclass, new UIntPtr(20261107))) throw new InvalidOperationException("RemoveWindowSubclass failed");
            if (cbtHook != IntPtr.Zero) { if (!UnhookWindowsHookEx(cbtHook)) throw new InvalidOperationException("UnhookWindowsHookEx failed"); cbtHook = IntPtr.Zero; }
            if (mode == "style") {
                long current = GetLong(ownWindow, -20).ToInt64();
                SetStyle(-20, (current & ~(long)NoActivate) | (originalExStyle & NoActivate)); Frame();
            }
        }
        Pump(100); Snapshot("after_guard_removed");
        Write("passive_show_complete", LocalState() + Foreground());
    }
    public static void Run(string requestedRole, string requestedMode, string controlPath, string outputPath) {
        if (IntPtr.Size != 8) throw new InvalidOperationException("This diagnostic targets the tested x64 host");
        role = requestedRole; mode = requestedMode;
        using (writer = new StreamWriter(new FileStream(outputPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read), new UTF8Encoding(false))) {
            WndProc wnd = WindowProc; HookProc veto = Veto; SubclassProc subclass = Subclass; SubclassProc observer = ActivationObserver; WinEventProc eventProc = ForegroundEvent;
            var roots = new List<GCHandle> { GCHandle.Alloc(wnd), GCHandle.Alloc(veto), GCHandle.Alloc(subclass), GCHandle.Alloc(observer), GCHandle.Alloc(eventProc) };
            IntPtr eventHook = IntPtr.Zero; bool observerInstalled = false;
            try {
                string className = "PebbleNoteOwnedProbe" + Process.GetCurrentProcess().Id;
                IntPtr module = GetModuleHandle(null);
                var wc = new WindowClass { size = (uint)Marshal.SizeOf(typeof(WindowClass)), proc = Marshal.GetFunctionPointerForDelegate(wnd), instance = module, background = new IntPtr(6), name = className };
                if (RegisterClassEx(ref wc) == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                ownWindow = CreateWindowEx(BaseExStyle, className, "PebbleNote validation " + role, BaseStyle,
                    role == "sentinel" ? 30 : 390, 30, 330, 160, IntPtr.Zero, IntPtr.Zero, module, IntPtr.Zero);
                if (ownWindow == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                deferredMessage = RegisterWindowMessage("PebbleNote.OwnedActivationProbe.V3.PostQuery");
                if (deferredMessage == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                observerInstalled = SetWindowSubclass(ownWindow, observer, new UIntPtr(20261108), UIntPtr.Zero);
                if (!observerInstalled) throw new InvalidOperationException("Observer subclass installation failed");
                Write("observer_installed", ",\"threadId\":" + GetCurrentThreadId() + ",\"deferredMessage\":" + deferredMessage);
                // The Node launcher hides the PowerShell console through STARTUPINFO.
                // Windows consumes that show-state on this process's first ShowWindow.
                // Tao also calls SW_HIDE while constructing an initially hidden window;
                // consume it explicitly before the tested visible transition.
                ShowWindow(ownWindow, 0);
                Write("startup_hide_consumed", ",\"visible\":" + B(IsWindowVisible(ownWindow)));
                eventHook = SetWinEventHook(3, 3, IntPtr.Zero, eventProc, 0, 0, 0);
                if (eventHook == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                if (role == "sentinel") { ShowWindow(ownWindow, 5); SetForegroundWindow(ownWindow); Pump(100); }
                Write("ready", ",\"hwnd\":" + ownWindow.ToInt64() + ",\"pid\":" + Process.GetCurrentProcess().Id + ",\"visible\":" + B(IsWindowVisible(ownWindow)) + Foreground());
                int consumed = 0; bool stop = false; uint allowedPid = 0, ownedPeerPid = 0; var lifetime = Stopwatch.StartNew();
                while (!stop && lifetime.ElapsedMilliseconds < 180000) {
                    Pump(10); string control;
                    using (var stream = new FileStream(controlPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                    using (var reader = new StreamReader(stream)) control = reader.ReadToEnd();
                    int end;
                    while ((end = control.IndexOf('\n', consumed)) >= 0) {
                        string line = control.Substring(consumed, end - consumed).Trim(); consumed = end + 1;
                        string[] parts = line.Split(' ');
                        if (parts[0] == "STOP") stop = true;
                        else if (parts[0] == "ACTIVATE" && role == "sentinel") {
                            Write("self_activation_begin", ",\"request\":" + long.Parse(parts[1], CultureInfo.InvariantCulture) + Foreground());
                            bool succeeded = SetForegroundWindow(ownWindow); Pump(50);
                            Write("activated", ",\"request\":" + long.Parse(parts[1], CultureInfo.InvariantCulture) + ",\"succeeded\":" + B(succeeded) + Foreground());
                        } else if (parts[0] == "ALLOW" && role == "sentinel") {
                            uint pid = uint.Parse(parts[1], CultureInfo.InvariantCulture);
                            bool succeeded = AllowSetForegroundWindow(pid);
                            if (succeeded) allowedPid = pid;
                            Write("allowed", ",\"pid\":" + pid + ",\"succeeded\":" + B(succeeded) + Foreground());
                        } else if (parts[0] == "ACTIVATE_OWNED" && role == "sentinel") {
                            long request = long.Parse(parts[1], CultureInfo.InvariantCulture);
                            uint pid = uint.Parse(parts[2], CultureInfo.InvariantCulture);
                            IntPtr target = new IntPtr(long.Parse(parts[3], CultureInfo.InvariantCulture));
                            if (pid == 0 || pid != allowedPid || target == IntPtr.Zero || !IsWindow(target) || Pid(target) != pid
                                || !IsWindowVisible(target) || !IsWindowEnabled(target) || GetForegroundWindow() != ownWindow)
                                throw new InvalidOperationException("Native activation requires the granted owned PID, live visible enabled HWND and sentinel foreground");
                            Write("native_activation_begin", ",\"request\":" + request + ",\"targetPid\":" + pid + ",\"targetHwnd\":" + target.ToInt64() + Foreground());
                            bool succeeded = SetForegroundWindow(target); Pump(50);
                            bool stillOwned = IsWindow(target) && Pid(target) == pid;
                            Write("native_activated", ",\"request\":" + request + ",\"targetPid\":" + pid + ",\"targetHwnd\":" + target.ToInt64()
                                + ",\"succeeded\":" + B(succeeded) + ",\"ownedAfter\":" + B(stillOwned) + Foreground());
                            if (!stillOwned) throw new InvalidOperationException("Owned activation target disappeared or changed process");
                        } else if (parts[0] == "ALLOW_BACK" && role == "target") {
                            uint pid = uint.Parse(parts[1], CultureInfo.InvariantCulture);
                            if (pid == 0 || pid != ownedPeerPid || GetForegroundWindow() != ownWindow)
                                throw new InvalidOperationException("Return grant requires the recorded owned sentinel PID and current target foreground");
                            bool succeeded = AllowSetForegroundWindow(pid);
                            Write("return_allowed", ",\"request\":" + long.Parse(parts[2], CultureInfo.InvariantCulture) + ",\"pid\":" + pid + ",\"succeeded\":" + B(succeeded) + Foreground());
                        } else if (parts[0] == "CHECKPOINT") {
                            Pump(50);
                            Write("checkpoint", ",\"request\":" + long.Parse(parts[1], CultureInfo.InvariantCulture)
                                + LocalState() + Foreground());
                        } else if (parts[0] == "GO" && role == "target") {
                            IntPtr sentinel = new IntPtr(long.Parse(parts[1], CultureInfo.InvariantCulture));
                            if (!IsWindow(sentinel) || Pid(sentinel) == 0 || Pid(sentinel) == (uint)Process.GetCurrentProcess().Id)
                                throw new InvalidOperationException("Owned separate-process sentinel is required");
                            ownedPeerPid = Pid(sentinel);
                            Experiment(sentinel.ToInt64(), veto, subclass);
                        } else throw new InvalidOperationException("Invalid owned probe command");
                    }
                }
                Write("stopped", ",\"requested\":" + B(stop) + Foreground());
            } finally {
                bool unobserved = !observerInstalled || RemoveWindowSubclass(ownWindow, observer, new UIntPtr(20261108));
                bool unhooked = eventHook == IntPtr.Zero || UnhookWinEvent(eventHook);
                bool destroyed = ownWindow == IntPtr.Zero || DestroyWindow(ownWindow);
                foreach (var item in roots) item.Free();
                if (!unobserved || !unhooked || !destroyed) throw new InvalidOperationException("Owned helper hook/window cleanup failed");
            }
        }
    }
}
