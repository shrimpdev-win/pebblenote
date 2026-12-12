param(
    [int]$RootProcessId = 0,
    [ValidateRange(1, 120)][int]$Samples = 30,
    [ValidateRange(250, 10000)][int]$IntervalMs = 1000,
    [switch]$AwaitRoot
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if (($AwaitRoot -and $RootProcessId -ne 0) -or (-not $AwaitRoot -and $RootProcessId -le 0)) {
    throw 'Use either a positive RootProcessId or AwaitRoot, never both.'
}
if (-not ('PebbleNativeProcessInventory' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public sealed class PebbleNativeProcessRow {
    public int ProcessId;
    public int ParentProcessId;
    public string Name;
}
public sealed class PebblePrivateWorkingSet {
    public long? Bytes;
    public int Error;
    public int Ex2Error;
    public string Method;
}
public sealed class PebbleProcessMetrics {
    public DateTime StartedUtc;
    public long WorkingSetBytes, PrivateCommitBytes;
    public PebblePrivateWorkingSet PrivateWorkingSet;
}
public static class PebbleNativeProcessInventory {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry {
        public uint Size, Usage, ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId, Threads, ParentProcessId;
        public int PriorityClassBase;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile;
    }
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool First(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Next(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [StructLayout(LayoutKind.Sequential)] private struct MemoryCountersEx {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage;
        public UIntPtr PrivateUsage;
    }
    [StructLayout(LayoutKind.Sequential)] private struct MemoryCountersEx2 {
        public uint Size, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage;
        public UIntPtr PrivateUsage, PrivateWorkingSetSize;
        public ulong SharedCommitUsage;
    }
    [DllImport("psapi.dll", EntryPoint = "GetProcessMemoryInfo", SetLastError = true)] private static extern bool GetMemoryInfo(IntPtr process, ref MemoryCountersEx counters, uint size);
    [DllImport("psapi.dll", SetLastError = true)] private static extern bool GetProcessMemoryInfo(IntPtr process, ref MemoryCountersEx2 counters, uint size);
    [DllImport("psapi.dll", SetLastError = true)] private static extern bool QueryWorkingSet(IntPtr process, IntPtr buffer, uint size);
    private static DateTime StartedUtc(IntPtr handle) {
        long created, exited, kernel, user;
        if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) throw new System.ComponentModel.Win32Exception();
        return DateTime.FromFileTimeUtc(created);
    }
    public static DateTime StartedUtc(int pid) {
        var handle = OpenProcess(0x1000, false, (uint)pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        try { return StartedUtc(handle); } finally { CloseHandle(handle); }
    }
    // QueryWorkingSet reports only resident pages. Shared is bit 8 (not ShareCount):
    // count non-shareable pages, never private commit or all share-count-one pages.
    // https://learn.microsoft.com/windows/win32/api/psapi/ns-psapi-psapi_working_set_block
    public static PebblePrivateWorkingSet PrivateWorkingSetFromPages(int pid, long workingSetBytes, DateTime expectedStart) {
        var result = new PebblePrivateWorkingSet { Method = "QueryWorkingSet_nonshareable_pages" };
        var handle = OpenProcess(0x410, false, (uint)pid); // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
        if (handle == IntPtr.Zero) { result.Error = Marshal.GetLastWin32Error(); return result; }
        try {
            if (StartedUtc(handle) != expectedStart) { result.Error = 87; return result; }
            const long maxBufferBytes = 128 * 1024 * 1024;
            long bufferBytes = Math.Max(4096, (workingSetBytes / Environment.SystemPageSize + 1025) * IntPtr.Size);
            for (int attempt = 0; attempt < 4 && bufferBytes <= maxBufferBytes; attempt++) {
                var buffer = Marshal.AllocHGlobal((int)bufferBytes);
                try {
                    Marshal.WriteIntPtr(buffer, IntPtr.Zero);
                    bool success = QueryWorkingSet(handle, buffer, (uint)bufferBytes);
                    int error = success ? 0 : Marshal.GetLastWin32Error();
                    long count = Marshal.ReadIntPtr(buffer).ToInt64();
                    if (success) {
                        if (count < 0 || count > bufferBytes / IntPtr.Size - 1) { result.Error = 24; return result; }
                        long pages = 0;
                        for (int i = 0; i < count; i++) {
                            if ((Marshal.ReadIntPtr(buffer, (i + 1) * IntPtr.Size).ToInt64() & 0x100L) == 0) pages++;
                        }
                        result.Bytes = pages * Environment.SystemPageSize;
                        result.Error = 0;
                        return result;
                    }
                    result.Error = error;
                    if (error != 24) return result; // ERROR_BAD_LENGTH supplies the required entry count.
                    bufferBytes = Math.Max(bufferBytes * 2, (count + 1025) * IntPtr.Size);
                } finally { Marshal.FreeHGlobal(buffer); }
            }
            result.Error = 24; // Bounded retries/capacity: unavailable, never a truncated sum.
            return result;
        } catch (System.ComponentModel.Win32Exception error) { result.Error = error.NativeErrorCode; return result; }
        finally { CloseHandle(handle); }
    }
    public static PebbleProcessMetrics Metrics(int pid) {
        var handle = OpenProcess(0x1000, false, (uint)pid);
        if (handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
        try {
            var counters = new MemoryCountersEx { Size = (uint)Marshal.SizeOf(typeof(MemoryCountersEx)) };
            if (!GetMemoryInfo(handle, ref counters, counters.Size)) throw new System.ComponentModel.Win32Exception();
            var metrics = new PebbleProcessMetrics { StartedUtc = StartedUtc(handle),
                WorkingSetBytes = checked((long)counters.WorkingSetSize.ToUInt64()),
                PrivateCommitBytes = checked((long)counters.PrivateUsage.ToUInt64()) };
            // EX2 needs Windows 10/11 22H2 + the September 2023 cumulative update.
            var extended = new MemoryCountersEx2 { Size = (uint)Marshal.SizeOf(typeof(MemoryCountersEx2)),
                PrivateWorkingSetSize = IntPtr.Size == 8 ? new UIntPtr(ulong.MaxValue) : new UIntPtr(uint.MaxValue) };
            bool success = GetProcessMemoryInfo(handle, ref extended, extended.Size);
            int ex2Error = success ? 0 : Marshal.GetLastWin32Error();
            ulong bytes = extended.PrivateWorkingSetSize.ToUInt64();
            ulong sentinel = IntPtr.Size == 8 ? ulong.MaxValue : uint.MaxValue;
            if (success && bytes != sentinel && bytes <= long.MaxValue) {
                metrics.PrivateWorkingSet = new PebblePrivateWorkingSet { Bytes = (long)bytes, Method = "GetProcessMemoryInfo_EX2" };
            } else {
                metrics.PrivateWorkingSet = PrivateWorkingSetFromPages(pid, metrics.WorkingSetBytes, metrics.StartedUtc);
                metrics.PrivateWorkingSet.Ex2Error = ex2Error == 0 ? 50 : ex2Error;
            }
            return metrics;
        } finally { CloseHandle(handle); }
    }
    public static PebbleNativeProcessRow[] Read() {
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception();
        try {
            var rows = new List<PebbleNativeProcessRow>();
            var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!First(snapshot, ref entry)) throw new System.ComponentModel.Win32Exception();
            do {
                rows.Add(new PebbleNativeProcessRow { ProcessId = (int)entry.ProcessId, ParentProcessId = (int)entry.ParentProcessId, Name = entry.ExeFile });
            } while (Next(snapshot, ref entry));
            return rows.ToArray();
        } finally { CloseHandle(snapshot); }
    }
    public static PebbleNativeProcessRow[] Descendants(int rootPid) {
        var inventory = Read();
        var members = new HashSet<int> { rootPid };
        bool added;
        do {
            added = false;
            foreach (var row in inventory) {
                if (members.Contains(row.ParentProcessId) && members.Add(row.ProcessId)) added = true;
            }
        } while (added);
        var rows = new List<PebbleNativeProcessRow>();
        foreach (var row in inventory) if (members.Contains(row.ProcessId)) rows.Add(row);
        rows.Sort((a, b) => a.ProcessId.CompareTo(b.ProcessId));
        return rows.ToArray();
    }
}
'@
}
if ($AwaitRoot) {
    # Compilation and PowerShell startup happen before the launcher creates the app.
    # Do not enumerate a profile or attach to an arbitrary pre-existing process.
    [ordered]@{
        type = 'memory_sampler_ready'
        protocolVersion = 1
        epochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        samples = $Samples
        intervalMs = $IntervalMs
    } | ConvertTo-Json -Compress
    [Console]::Out.Flush()
    $requestLine = [Console]::ReadLine()
    if ([string]::IsNullOrWhiteSpace($requestLine)) { throw 'Launcher closed before supplying the owned PID.' }
    $request = $requestLine | ConvertFrom-Json
    $requestedPid = 0
    if (-not [int]::TryParse([string]$request.rootPid, [ref]$requestedPid) -or $requestedPid -le 0) {
        throw 'Invalid owned root PID.'
    }
    $RootProcessId = $requestedPid
    [ordered]@{
        type = 'memory_sampler_root_received'
        rootPid = $RootProcessId
        epochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } | ConvertTo-Json -Compress
    [Console]::Out.Flush()
}
$rootStartedUtc = [PebbleNativeProcessInventory]::StartedUtc($RootProcessId)
$clock = [System.Diagnostics.Stopwatch]::StartNew()

for ($sample = 0; $sample -lt $Samples; $sample++) {
    $startedMs = $clock.Elapsed.TotalMilliseconds
    $startedEpochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ([PebbleNativeProcessInventory]::StartedUtc($RootProcessId) -ne $rootStartedUtc) {
        throw 'Root process identity changed; refusing PID-reuse contamination.'
    }

    # Only PID/parent/name metadata is queried. Command lines of unrelated processes are
    # neither requested nor written. A single snapshot includes every descendant WebView2
    # browser/renderer/GPU/utility process instead of assuming one renderer per note.
    $inventory = @([PebbleNativeProcessInventory]::Descendants($RootProcessId))

    # Read counters and creation time from handles. Get-Process/Refresh/StartTime can
    # repeat system-wide .NET process discovery for every row on Windows PowerShell.

    $rows = @()
    $missing = @()
    foreach ($entry in $inventory) {
        try {
            $metrics = [PebbleNativeProcessInventory]::Metrics([int]$entry.ProcessId)
            if ($entry.ProcessId -eq $RootProcessId -and $metrics.StartedUtc -ne $rootStartedUtc) {
                throw 'Root process identity changed during this sample.'
            }
            $private = $metrics.PrivateWorkingSet
            $rows += [ordered]@{
                pid = [int]$entry.ProcessId
                parentPid = [int]$entry.ParentProcessId
                name = [string]$entry.Name
                startedUtc = $metrics.StartedUtc.ToString('o')
                workingSetBytes = $metrics.WorkingSetBytes
                privateCommitBytes = $metrics.PrivateCommitBytes
                privateWorkingSetBytes = $private.Bytes
                privateWorkingSetError = $private.Error
                privateWorkingSetMethod = $private.Method
                privateWorkingSetEx2Error = $private.Ex2Error
            }
        } catch { $missing += [int]$entry.ProcessId }
    }
    if (-not ($rows | Where-Object { $_.pid -eq $RootProcessId }) -and $missing -notcontains $RootProcessId) {
        $missing += $RootProcessId
    }

    $ws = 0L
    $commit = 0L
    $privateWs = 0L
    $privateComplete = $missing.Count -eq 0
    foreach ($row in $rows) {
        $ws += $row.workingSetBytes
        $commit += $row.privateCommitBytes
        if ($null -eq $row.privateWorkingSetBytes) { $privateComplete = $false }
        else { $privateWs += $row.privateWorkingSetBytes }
    }
    [ordered]@{
        type = 'process_memory_sample'
        sample = $sample
        epochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        sampleStartedEpochMs = $startedEpochMs
        elapsedMs = $clock.Elapsed.TotalMilliseconds
        samplerDurationMs = $clock.Elapsed.TotalMilliseconds - $startedMs
        rootPid = $RootProcessId
        rootStartedUtc = $rootStartedUtc.ToString('o')
        processCount = $rows.Count
        workingSetBytes = $ws
        privateCommitBytes = $commit
        privateWorkingSetBytes = $(if ($privateComplete) { $privateWs } else { $null })
        missingPids = @($missing)
        privateWorkingSetError = $(if ($privateComplete) { $null } else { 'private_working_set_unavailable_for_some_processes; see process errors and missingPids' })
        processes = @($rows)
    } | ConvertTo-Json -Depth 6 -Compress

    $remaining = $IntervalMs - ($clock.Elapsed.TotalMilliseconds - $startedMs)
    if ($sample + 1 -lt $Samples -and $remaining -gt 0) { Start-Sleep -Milliseconds ([int]$remaining) }
}
