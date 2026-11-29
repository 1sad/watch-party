# Freezes one process of the running app, so §14's silence rungs can be read
# (T246, T247, T247b).
#
# Why the sidecar and never the window: a suspended window stops draining its
# sidecar's stdout, the pipe fills, the sidecar's next log write blocks, and its
# event loop stops with it - so the 10 s / 20 s rungs the freeze was meant to
# show never fire, and on resume the log has no line at all (T247's friction).
# Freezing the sidecar alone leaves the window draining its output; only the
# sidecar's own timers stop, which is exactly a machine that has gone quiet
# without closing a single socket - the case §14 rows 2 and 3 are about.
#
# The window cannot be frozen by accident: it is refused by name and by the fact
# that it owns a visible top-level window, and by default the target is resolved
# from the room's own listening port, which only a sidecar holds.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests/tools/freeze.ps1 -RoomPort <port> [-Seconds 26]
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests/tools/freeze.ps1 -RoomPort <port> -Suspend
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests/tools/freeze.ps1 -RoomPort <port> -Resume
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests/tools/freeze.ps1 -Pid <sidecar pid> -Seconds 12
#
# -RoomPort is the room's port as the window's own invitation shows it
# (`ws://127.0.0.1:<port>/`), so two windows are told apart by the room each one
# serves rather than by guessing which node.exe is which. -Pid is for the case the
# port is not readable (a room that has not opened yet).
#
# stdout carries the resolved target first, then one line per action - pid, name,
# room port, and the instant and length of the freeze - so a wrong target, or a
# shorter freeze than asked for, shows in this tool's own output. A failure is one
# line on stderr and exit 2. ASCII only: PowerShell's default Get-Content renders
# an em dash as garbage exactly when a quoted log line is the evidence (AGENTS.md
# rule 10).
#
# Nothing is installed and nothing system-wide changes: a suspended process is one
# own thread range, and -Resume (or the process exiting) puts it back.
[CmdletBinding()]
param(
  # The sidecar's own pid. `-Pid` by alias, because $Pid is a read-only automatic
  # variable in PowerShell and a parameter of that name cannot bind.
  [Alias('Pid')]
  [int]$MatchPid = 0,

  # The room's listening port: the one a window's invitation names.
  [int]$RoomPort = 0,

  # Suspend, wait this long, resume - one invocation for a whole rung.
  [int]$Seconds = 0,

  # Or suspend now and resume later, by hand.
  [switch]$Suspend,
  [switch]$Resume
)

$usage =
  'usage: freeze.ps1 -RoomPort <port> [-Seconds 26] | -RoomPort <port> -Suspend | -RoomPort <port> -Resume | -Pid <pid> -Seconds <n>'

function Stop-WithLine([string]$message, [int]$code = 2) {
  [Console]::Error.WriteLine("freeze: $message")
  exit $code
}

$action = $null
if ($Seconds -gt 0) { $action = 'cycle' }
elseif ($Suspend) { $action = 'suspend' }
elseif ($Resume) { $action = 'resume' }
if ($null -eq $action) { Stop-WithLine $usage }
if ($Suspend -and $Resume) { Stop-WithLine 'choose -Suspend or -Resume, not both' }
if ($MatchPid -ne 0 -and $RoomPort -ne 0) { Stop-WithLine 'give -RoomPort or -Pid, not both' }

# The target: the process that listens on the room's port (a sidecar, by
# definition), or the pid the caller named.
$targetPid = $MatchPid
if ($RoomPort -ne 0) {
  # A dual-stack listener is reported once as `::` and once as `0.0.0.0`, so the
  # first row is taken as it comes: both name the same process.
  $listener = Get-NetTCPConnection -LocalPort $RoomPort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($null -eq $listener) {
    Stop-WithLine "nothing is listening on room port $RoomPort - is the room open?"
  }
  $targetPid = [int]$listener.OwningProcess
}
if ($targetPid -eq 0) { Stop-WithLine $usage }

$target = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if ($null -eq $target) { Stop-WithLine "no process with pid $targetPid" }

# The window is the one process that must not be frozen. Two readings, either of
# which is enough: its name, and its visible top-level window.
if ($target.ProcessName -like 'WatchParty*') {
  Stop-WithLine "pid $targetPid is the window ($($target.ProcessName)), not its sidecar: freezing it stalls the sidecar's stdout drain and hides the rung"
}
if ($target.MainWindowHandle.ToInt64() -ne 0) {
  Stop-WithLine "pid $targetPid owns a window ('$($target.MainWindowTitle)'), so it is not the sidecar"
}

if (-not ('SidecarFreezer' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class SidecarFreezer {
    // PROCESS_SUSPEND_RESUME: all the two calls below need.
    public const int PROCESS_SUSPEND_RESUME = 0x0800;

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(int access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("ntdll.dll")]
    public static extern int NtSuspendProcess(IntPtr process);

    [DllImport("ntdll.dll")]
    public static extern int NtResumeProcess(IntPtr process);
}
'@
}

function Get-Stamp {
  (Get-Date).ToString('HH:mm:ss.fff')
}

function Suspend-Target([IntPtr]$handle) {
  $status = [SidecarFreezer]::NtSuspendProcess($handle)
  if ($status -ne 0) { Stop-WithLine ('NtSuspendProcess failed, status 0x{0:x8}' -f $status) }
}

function Resume-Target([IntPtr]$handle) {
  $status = [SidecarFreezer]::NtResumeProcess($handle)
  if ($status -ne 0) { Stop-WithLine ('NtResumeProcess failed, status 0x{0:x8}' -f $status) }
}

$portNote = if ($RoomPort -ne 0) { " room=$RoomPort" } else { '' }
Write-Output "target: pid=$targetPid name=$($target.ProcessName)$portNote"

$handle = [SidecarFreezer]::OpenProcess([SidecarFreezer]::PROCESS_SUSPEND_RESUME, $false, $targetPid)
if ($handle -eq [IntPtr]::Zero) {
  $error = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  Stop-WithLine "cannot open pid ${targetPid} for suspend/resume (Win32 error $error)"
}

try {
  switch ($action) {
    'suspend' {
      Suspend-Target $handle
      Write-Output "suspended at $(Get-Stamp) - the other windows see this one go quiet"
    }
    'resume' {
      Resume-Target $handle
      Write-Output "resumed at $(Get-Stamp)"
    }
    'cycle' {
      Suspend-Target $handle
      $began = Get-Date
      Write-Output "suspended at $(Get-Stamp) for $Seconds s"
      Start-Sleep -Seconds $Seconds
      Resume-Target $handle
      $elapsed = ((Get-Date) - $began).TotalSeconds
      Write-Output ('resumed at {0} after {1:n1} s' -f (Get-Stamp), $elapsed)
    }
  }
}
finally {
  [void][SidecarFreezer]::CloseHandle($handle)
}

exit 0
