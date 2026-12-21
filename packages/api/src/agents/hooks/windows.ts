import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

function bind() {
  // Load the native module only for Windows command hooks.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi: typeof import('koffi') = require('koffi');
  const kernel = koffi.load('kernel32.dll');
  return {
    event: kernel.func('__stdcall', 'CreateEventW', 'void *', ['void *', 'int', 'int', 'str16']),
    signal: kernel.func('__stdcall', 'SetEvent', 'int', ['void *']),
    create: kernel.func('__stdcall', 'CreateJobObjectW', 'void *', ['void *', 'void *']),
    set: kernel.func('__stdcall', 'SetInformationJobObject', 'int', [
      'void *',
      'int',
      'void *',
      'uint32',
    ]),
    open: kernel.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'int', 'uint32']),
    assign: kernel.func('__stdcall', 'AssignProcessToJobObject', 'int', ['void *', 'void *']),
    close: kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']),
  };
}

let bindings: ReturnType<typeof bind> | undefined;

/** A separate event leaves the hook's redirected stdin entirely available for JSON. */
export function createGate(name: string) {
  const api = (bindings ??= bind());
  const event: bigint | null = api.event(null, 1, 0, name);
  if (event === null) {
    throw new Error('Could not create hook start event');
  }

  return {
    release() {
      if (!api.signal(event)) {
        throw new Error('Could not start hook');
      }
    },
    close() {
      api.close(event);
    },
  };
}

/** The shell is still waiting for its start event. Only this process holds the job handle. */
function createJob(pid: number): () => void {
  const api = (bindings ??= bind());
  const job: bigint | null = api.create(null, null);
  if (job === null) {
    throw new Error('Could not create hook job');
  }
  try {
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two LARGE_INTEGERs then LimitFlags.
    const limits = Buffer.alloc(process.arch === 'ia32' ? 112 : 144);
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    if (!api.set(job, JobObjectExtendedLimitInformation, limits, limits.length)) {
      throw new Error('Could not configure hook job');
    }
    const root: bigint | null = api.open(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
    if (root === null) {
      throw new Error('Could not open hook process');
    }
    try {
      if (!api.assign(job, root)) {
        throw new Error('Could not assign hook process to job');
      }
    } finally {
      api.close(root);
    }
    return () => api.close(job);
  } catch (error) {
    api.close(job);
    throw error;
  }
}

export function createWindowsReaper(child: ChildProcess, pid: number, grace: number) {
  const close = createJob(pid);
  let state: 'running' | 'aborting' | 'closed' = 'running';
  const finish = (): void => {
    state = 'closed';
    close();
  };
  return {
    reap() {
      if (state !== 'running') {
        return;
      }
      state = 'aborting';
      // PowerShell can exit first. The job still owns its descendants until the deadline.
      setTimeout(finish, grace).unref();
      try {
        spawn('taskkill', ['/pid', String(pid), '/t'], { stdio: 'ignore' }).once('error', () =>
          child.kill(),
        );
      } catch {
        child.kill();
      }
    },
    sweep() {
      if (state === 'running') {
        finish();
      }
    },
  };
}
