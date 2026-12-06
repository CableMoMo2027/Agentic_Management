import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

/**
 * P00-03 Probe 3a: Verified Process-Tree Kill via Windows Job Objects (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).
 * Spawns a parent process that spawns a long-lived grandchild process, assigns the parent to a
 * Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, closes the Job handle, and verifies BOTH
 * parent and grandchild PIDs are terminated (zero orphan processes).
 */
if (platform() !== 'win32') {
  console.log(`SKIP: Windows Job Object probe skipped on non-Windows platform (${platform()}).`);
  process.exit(0);
}

const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class Win32Job {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    public static IntPtr CreateKillOnCloseJob() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed: " + Marshal.GetLastWin32Error());
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(length);
        try {
            Marshal.StructureToPtr(info, ptr, false);
            if (!SetInformationJobObject(job, 9, ptr, (uint)length)) {
                throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
            }
        } finally {
            Marshal.FreeHGlobal(ptr);
        }
        return job;
    }
}
"@

$pidFile = Join-Path $env:TEMP ("agentic-job-grandchild-" + [Guid]::NewGuid().ToString() + ".pid")
$job = [Win32Job]::CreateKillOnCloseJob()
try {
    $env:AGENTIC_PID_FILE = $pidFile
    $parentScript = "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(process.env.AGENTIC_PID_FILE, String(child.pid)); setInterval(() => {}, 1000);"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "node"
    $psi.Arguments = '-e "' + $parentScript + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $parent = [System.Diagnostics.Process]::Start($psi)
    if (-not [Win32Job]::AssignProcessToJobObject($job, $parent.Handle)) {
        throw "AssignProcessToJobObject failed"
    }
    $deadline = (Get-Date).AddSeconds(5)
    while (-not (Test-Path $pidFile) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 50 }
    if (-not (Test-Path $pidFile)) { throw "Grandchild PID file not created within 5s" }
    $grandchildPid = [int](Get-Content $pidFile -Raw).Trim()
    $parentPid = $parent.Id

    # Verify both are alive before closing Job Object
    $pAliveBefore = $null -ne (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)
    $gAliveBefore = $null -ne (Get-Process -Id $grandchildPid -ErrorAction SilentlyContinue)
    if (-not ($pAliveBefore -and $gAliveBefore)) {
        throw "Expected both parent ($parentPid) and grandchild ($grandchildPid) alive before kill"
    }

    # Close Job Object -> OS must terminate entire process tree
    [void][Win32Job]::CloseHandle($job)
    $job = [IntPtr]::Zero
    Start-Sleep -Milliseconds 300

    $pAliveAfter = $null -ne (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)
    $gAliveAfter = $null -ne (Get-Process -Id $grandchildPid -ErrorAction SilentlyContinue)
    if ($pAliveAfter -or $gAliveAfter) {
        throw "ORPHAN LEAK: parentAlive=$pAliveAfter grandchildAlive=$gAliveAfter"
    }
    Write-Output "PASS: Windows Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) terminated parent=$parentPid and grandchild=$grandchildPid cleanly (0 orphans)."
} finally {
    if ($job -ne [IntPtr]::Zero) { [void][Win32Job]::CloseHandle($job) }
    if (Test-Path $pidFile) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }
}
`;

const res = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', psScript],
  { encoding: 'utf8' },
);

if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
