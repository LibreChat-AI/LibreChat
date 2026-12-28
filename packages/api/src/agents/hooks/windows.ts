import { spawn } from 'node:child_process';
import parse from 'cross-spawn/lib/parse.js';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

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

/** PowerShell also ends a string at a typographic single quote, so those are doubled too. */
const literal = (value: string): string => `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'`;

/** One argument, as Windows programs split their command line. */
function quote(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Starts a program, a `.cmd` file or a script with a `#!` line in a job of its own, so that nothing
 * it leaves behind outlives it. The program gets the pipes themselves: .NET starts it, because
 * PowerShell would decode and re-encode what it writes.
 */
export function spawnWindowsProgram(
  command: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess {
  const parsed = parse(command, args, options);
  if (!parsed.file) {
    throw new Error('The program was not found');
  }
  const line = parsed.options.windowsVerbatimArguments ? parsed.args : parsed.args.map(quote);
  const script = `${setup(false)}
try {
  $start = New-Object Diagnostics.ProcessStartInfo ${literal(parsed.command)}, ${literal(line.join(' '))}
  $start.UseShellExecute = $false
  $program = [Diagnostics.Process]::Start($start)
  $program.WaitForExit()
} catch {
  exit 1
}
exit $program.ExitCode`;
  return spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    options,
  );
}

/**
 * A script block forgets the exit status of the last program in it, which is how a hook blocks or
 * reports an error, and that a program was not found. Read inside the block, right after its last
 * statement, as bash would. PowerShell also keeps the status of an earlier program, so that one
 * does not count where the last command itself is what failed: `{0}` and `{1}` are its place.
 */
const STATUS = `
;if (-not $?) {
  $failed = $Error[0]; $at = $failed.InvocationInfo
  $own = $at -and -not $at.ScriptName -and $failed.FullyQualifiedErrorId -notlike 'NativeCommandError*' -and
    ($at.ScriptLineNumber -gt {0} -or ($at.ScriptLineNumber -eq {0} -and $at.OffsetInLine -ge {1}))
  if ($LASTEXITCODE -and -not $own) { exit $LASTEXITCODE }
  if ($failed.CategoryInfo.Reason -eq 'CommandNotFoundException') { exit 127 }
}`;

export function windowsCommand(command: string, blocking: boolean): string {
  // A using directive or param block must remain first in the original script.
  // Forward pipeline input only for a reference in the outer scope. Otherwise
  // leave the redirected stream available to raw stdin readers.
  return `${setup(blocking)}
$source = ${literal(command)}
$hook = [scriptblock]::Create($source)
foreach ($block in $hook.Ast.EndBlock, $hook.Ast.ProcessBlock, $hook.Ast.BeginBlock) {
  if ($block.Statements.Count) {
    $end = $block.Statements[$block.Statements.Count - 1].Extent.EndOffset
    $commands = @($block.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true))
    $line = 0; $column = 0
    if ($commands.Count) {
      $line = $commands[-1].Extent.StartLineNumber; $column = $commands[-1].Extent.StartColumnNumber
    }
    $status = ${literal(STATUS)}.Replace('{0}', $line).Replace('{1}', $column)
    $hook = [scriptblock]::Create($source.Insert($end, $status))
    break
  }
}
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
