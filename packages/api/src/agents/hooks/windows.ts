import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/**
 * Windows PowerShell owns the only handle to an unnamed, non-inheritable job.
 * The kernel closes it on any shell exit, including forced termination. Attach
 * before running plugin code so even a short-lived shell cannot orphan a worker.
 */
function setup(blocking: boolean): string {
  return `try {
  Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop
  Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class HookJob {
    [DllImport("kernel32.dll")]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int type, byte[] limits, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static bool Attach() {
        // Leave the raw handle open for the lifetime of this shell.
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two 64-bit times and LimitFlags.
        byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        return job != IntPtr.Zero && SetInformationJobObject(job, 9, limits, limits.Length)
            && AssignProcessToJobObject(job, new IntPtr(-1)); // current process pseudo-handle
    }
}
'@
  if (-not [HookJob]::Attach()) { throw 'Job assignment failed' }
} catch {
  [Console]::Error.WriteLine('Plugin hook command could not start')
  exit ${blocking ? 2 : 1}
}`;
}

export function windowsCommand(command: string, blocking: boolean): string {
  // A using directive or param block must remain first in the original script.
  // Forward pipeline input only for a reference in the outer scope. Otherwise
  // leave the redirected stream available to raw stdin readers.
  return `${setup(blocking)}
$hook = [scriptblock]::Create('${command.replace(/'/g, "''")}')
if ($hook.Ast.Find({ param($n) $n -is [System.Management.Automation.Language.VariableExpressionAst] -and $n.VariablePath.UserPath -eq 'input' }, $false)) {
  [Console]::In.ReadToEnd() | & $hook
} else {
  & $hook
}`;
}

export function createWindowsReaper(child: ChildProcess, pid: number, grace: number) {
  let finished = false;
  return {
    reap() {
      if (finished) {
        return;
      }
      finished = true;
      // Use Node's process handle at the deadline. If the shell has already
      // exited its job is closed and the old PID could belong to another process.
      setTimeout(() => child.kill('SIGKILL'), grace).unref();
      try {
        spawn('taskkill', ['/pid', String(pid), '/t'], { stdio: 'ignore' }).once('error', () =>
          child.kill(),
        );
      } catch {
        child.kill();
      }
    },
    sweep() {
      finished = true;
    },
  };
}
