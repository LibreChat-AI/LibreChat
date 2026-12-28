import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createReaper } from './reaper';

let base: string;
let children: ChildProcess[];

function run(command: string): ChildProcess {
  const child = spawn('bash', ['-c', command], {
    detached: true,
    stdio: 'ignore',
    env: { PATH: process.env.PATH },
  });
  children.push(child);
  return child;
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') {
      return false;
    }
    return true;
  }
  if (process.platform === 'win32') {
    return false;
  }
  if (process.platform !== 'linux') {
    try {
      return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
        .trim()
        .startsWith('Z');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw err;
      }
      return true;
    }
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ESRCH') {
      return true;
    }
    throw err;
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!condition()) {
    throw new Error(`Timed out waiting for: ${label}`);
  }
}

beforeEach(async () => {
  children = [];
  base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-reaper-'));
});

afterEach(async () => {
  for (const child of children) {
    if (typeof child.pid !== 'number') continue;
    try {
      if (process.platform === 'win32') {
        child.kill('SIGKILL');
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      // A successful test has already terminated this group.
    }
  }
  await fs.promises.rm(base, { recursive: true, force: true });
});

/** Windows `createReaper` coverage lives in `windows.spec.ts` and `executor.spec.ts`. */
const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

posixDescribe('createReaper (POSIX process groups)', () => {
  test('reap terminates a compliant process tree at SIGTERM', async () => {
    const child = run('sleep 30 & wait');
    await waitFor(() => typeof child.pid === 'number', 'child pid');
    const rootPid = child.pid as number;
    createReaper(child, 5_000).reap();
    await waitFor(() => isGone(rootPid), `root process ${rootPid} to exit`);
    expect(isGone(rootPid)).toBe(true);
  });

  test('escalates to SIGKILL when the tree ignores SIGTERM', async () => {
    const pidFile = path.join(base, 'stubborn.pid');
    // Publish only after the PID is written: file existence alone can expose an
    // empty file between shell redirection and echo, which Number('') turns into 0.
    const child = run(
      `trap '' TERM; echo $$ > "${pidFile}.tmp"; mv "${pidFile}.tmp" "${pidFile}"; sleep 30`,
    );
    await waitFor(() => fs.existsSync(pidFile), `pid file ${pidFile}`);
    const rootPid = Number((await fs.promises.readFile(pidFile, 'utf8')).trim());
    createReaper(child, 200).reap();
    /** SIGTERM alone leaves the trap-protected root running. */
    expect(isGone(rootPid)).toBe(false);
    await waitFor(() => isGone(rootPid), `stubborn process ${rootPid} to exit`);
    expect(isGone(rootPid)).toBe(true);
  });

  test('sweep reaps a group that outlived a clean root exit', async () => {
    const pidFile = path.join(base, 'worker.pid');
    const child = run(
      `bash -c 'trap "" TERM; echo $$ > "${pidFile}.tmp"; mv "${pidFile}.tmp" "${pidFile}"; sleep 30' >/dev/null 2>&1 & exit 0`,
    );
    const reaper = createReaper(child, 200);
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    await closed;
    await waitFor(() => fs.existsSync(pidFile), `pid file ${pidFile}`);
    const workerPid = Number((await fs.promises.readFile(pidFile, 'utf8')).trim());
    expect(isGone(workerPid)).toBe(false);
    reaper.sweep();
    await waitFor(() => isGone(workerPid), `worker process ${workerPid} to exit`);
    expect(isGone(workerPid)).toBe(true);
  });
});
