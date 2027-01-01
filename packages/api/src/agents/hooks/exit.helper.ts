import fs from 'fs';
import { execFileSync } from 'node:child_process';

const ROUNDS = 200;
const ROUND_MS = 25;

export function isGone(pid: number): boolean {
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

/**
 * Counts rounds, not elapsed time: after a pause of the test process, overdue timers
 * run and the condition is checked again before the wait gives up.
 */
export async function waitFor(
  condition: () => boolean,
  label: string,
  detail?: () => string,
): Promise<void> {
  for (let round = 0; round < ROUNDS; round++) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, ROUND_MS));
  }
  if (!condition()) {
    throw new Error(`Timed out waiting for: ${label}${detail ? `; ${detail()}` : ''}`);
  }
}

/** On Linux: pid, name, state, parent, group and session. */
function describeState(pid: number): string {
  if (process.platform !== 'linux') {
    return 'not read on this platform';
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')') + 1;
    return stat.slice(0, end) + stat.slice(end).split(' ', 5).join(' ');
  } catch (err) {
    return String(err);
  }
}

function describeForced({ mock }: jest.SpiedFunction<typeof process.kill>): string {
  const sent = mock.calls.flatMap(([pid, signal], index) => {
    if (signal !== 'SIGKILL') {
      return [];
    }
    const { type, value } = mock.results[index];
    return [type === 'throw' ? `to ${pid} failed (${value})` : `sent to ${pid}`];
  });
  return sent.join(', ') || 'not sent';
}

/** `kill` is a spy on `process.kill` from before the process was told to end. */
export function waitForExit(
  pid: number,
  name: string,
  kill: jest.SpiedFunction<typeof process.kill>,
): Promise<void> {
  return waitFor(
    () => isGone(pid),
    `${name} process ${pid} to exit`,
    () => `state: ${describeState(pid)}; SIGKILL: ${describeForced(kill)}`,
  );
}
