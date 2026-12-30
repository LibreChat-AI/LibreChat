import path from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { at } from './json.mts';

const PROGRAM = path.join(import.meta.dirname, '..', 'setup', 'fake-code-server.js');

/** The code service of the mock e2e tests, in a process of its own. */
export class Code {
  private child: ChildProcess | undefined;
  private origin = '';

  /** Returns the address the app reaches it at. */
  async start(): Promise<string> {
    const child = spawn(process.execPath, [PROGRAM], {
      stdio: ['ignore', 'pipe', 'inherit'],
      /* It picks its own port as it binds, so no other process can take it first. */
      env: { ...process.env, E2E_CODE_API_PORT: '0' },
    });
    this.child = child;
    const [line] = await Promise.race([
      once(createInterface({ input: child.stdout }), 'line'),
      once(child, 'exit').then(() => {
        throw new Error('The code service exited early');
      }),
    ]);
    this.origin = new URL(String(line).slice(String(line).indexOf('http://'))).origin;
    return `${this.origin}/v1`;
  }

  /** The names of the files that each execution got, oldest first. */
  async inputs(): Promise<string[][]> {
    const seen = await (await fetch(`${this.origin}/__debug/uploads`)).json();
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    return list(at(seen, 'execs')).map((exec) => list(at(exec, 'fileNames')).map(String));
  }

  /** Each execution's code, and how its request ended: `answered`, `dropped` or not yet. */
  async runs(): Promise<{ code: string; ended?: string }[]> {
    const seen = await (await fetch(`${this.origin}/__debug/uploads`)).json();
    const execs = at(seen, 'execs');
    if (!Array.isArray(execs)) return [];
    return execs.map((exec) => {
      const ended = at(exec, 'ended');
      return { code: String(at(exec, 'code')), ...(ended != null && { ended: String(ended) }) };
    });
  }

  /** The token that each execution was signed in with, oldest first. */
  async bearers(): Promise<unknown[]> {
    const seen = await (await fetch(`${this.origin}/__debug/uploads`)).json();
    const execs = at(seen, 'execs');
    return Array.isArray(execs) ? execs.map((exec) => at(exec, 'authorization')) : [];
  }

  async stop(): Promise<void> {
    if (!this.child || this.child.exitCode != null || this.child.signalCode != null) return;
    const ended = once(this.child, 'exit');
    this.child.kill();
    await ended;
  }
}
