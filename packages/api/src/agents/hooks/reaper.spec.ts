import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { isGone, waitFor, waitForExit } from './exit.helper';
import { createReaper } from './reaper';

let base: string;
let children: ChildProcess[];
let kill: jest.SpiedFunction<typeof process.kill>;

function run(command: string): ChildProcess {
  const child = spawn('bash', ['-c', command], {
    detached: true,
    stdio: 'ignore',
    env: { PATH: process.env.PATH },
  });
  children.push(child);
  return child;
}

beforeEach(async () => {
  children = [];
  kill = jest.spyOn(process, 'kill');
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
    await waitForExit(rootPid, 'root', kill);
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
    await waitForExit(rootPid, 'stubborn', kill);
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
    await waitForExit(workerPid, 'worker', kill);
    expect(isGone(workerPid)).toBe(true);
  });
});
