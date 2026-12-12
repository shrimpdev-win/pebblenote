# Capability probe only: creates and closes a private station. It never connects this
# process to the station, creates a desktop, reads/writes a clipboard, or switches UI.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class PebblePrivateStationProbe {
    [StructLayout(LayoutKind.Sequential)] private struct Attributes {
        public int Length;
        public IntPtr Descriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool Inherit;
    }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string descriptor, uint revision, out IntPtr result, IntPtr size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, ref Attributes attributes);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseWindowStation(IntPtr station);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder value, uint bytes, out uint required);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
    public static object[] Probe() {
        string sid = WindowsIdentity.GetCurrent().User.Value;
        IntPtr descriptor;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:P(A;;GA;;;SY)(A;;GA;;;" + sid + ")", 1, out descriptor, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
        try {
            var attributes = new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Descriptor = descriptor, Inherit = false };
            var results = new System.Collections.Generic.List<object>();
            foreach (var requested in new string[] { "PebbleValidation-" + Guid.NewGuid().ToString("N"), null }) {
                var station = CreateWindowStationW(requested, 1, 0x10000000, ref attributes);
                int error = station == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
                string name = null;
                bool closed = false;
                if (station != IntPtr.Zero) {
                    try {
                        var value = new StringBuilder(512);
                        uint needed;
                        if (GetUserObjectInformationW(station, 2, value, 1024, out needed)) name = value.ToString();
                    } finally { closed = CloseWindowStation(station); }
                }
                results.Add(new { requestedKind = requested == null ? "generated_name_create_only" : "unique_name_create_only", created = station != IntPtr.Zero, errorCode = error, stationName = name, closed = closed });
            }
            return results.ToArray();
        } finally { LocalFree(descriptor); }
    }
}
'@
[ordered]@{
    type = 'private_window_station_capability_probe'
    epochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    clipboardAccessed = $false
    processStationChanged = $false
    results = @([PebblePrivateStationProbe]::Probe())
} | ConvertTo-Json -Depth 5 -Compress
