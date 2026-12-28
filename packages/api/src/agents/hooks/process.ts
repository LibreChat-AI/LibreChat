import { spawn as spawnProcess } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createReaper } from './reaper';

const MAX_STREAM_BYTES = 1_048_576;

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Written to standard input, which is then closed. */
  input: string;
  signal: AbortSignal;
  /** Time between asking the process tree to end and ending it by force. */
  killGraceMs: number;
  /** Defaults to Node's own. */
  spawn?: Spawn;
}

export interface ProcessResult {
  /** `null` when a signal ended the process. */
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  /** Whether standard output went over the limit and was cut. */
  truncated: boolean;
}

/** How a process ended that did not succeed, for logs and for the person who is asked. */
export function describeExit(code: number | null): string {
  return code === null ? 'was ended before it could answer' : `exited with status ${code}`;
}

interface Captured {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function capture(stream: NodeJS.ReadableStream | null): Captured {
  const captured: Captured = { chunks: [], bytes: 0, truncated: false };
  stream?.on('data', (chunk: Buffer) => {
    const kept = chunk.subarray(0, MAX_STREAM_BYTES - captured.bytes);
    captured.truncated ||= kept.byteLength < chunk.byteLength;
    if (kept.byteLength > 0) {
      captured.chunks.push(kept);
      captured.bytes += kept.byteLength;
    }
  });
  return captured;
}

/** Runs one program outside the LibreChat process and collects what it writes until it has ended. */
export function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  const { command, args, cwd, env, input, signal, killGraceMs, spawn = spawnProcess } = request;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const reaper = createReaper(child, killGraceMs);
    const onAbort = (): void => reaper.reap();
    signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
    /**
     * A descendant holding the captured pipes delays `close` until it dies. It is ended at `exit`,
     * and where that does not reach it, the pipes are closed after the same grace period.
     */
    let release: NodeJS.Timeout | undefined;
    child.on('exit', () => {
      reaper.sweep();
      release = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, killGraceMs);
    });
    child.on('close', (code) => {
      clearTimeout(release);
      signal.removeEventListener('abort', onAbort);
      reaper.sweep();
      resolve({
        code,
        stdout: Buffer.concat(stdout.chunks),
        stderr: Buffer.concat(stderr.chunks),
        truncated: stdout.truncated,
      });
    });
    child.stdin?.on('error', () => {
      /* A program that never reads its input closes the pipe early; that is no failure. */
    });
    child.stdin?.end(input);
  });
}
