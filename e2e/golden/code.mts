import path from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { freePort } from './server.mts';
import { at } from './json.mts';

const PROGRAM = path.join(import.meta.dirname, '..', 'setup', 'fake-code-server.js');

/** The code service of the mock e2e tests, in a process of its own. */
export class Code {
  private child: ChildProcess | undefined;
  private origin = '';

  /** Returns the address the app reaches it at. */
  async start(): Promise<string> {
    const port = await freePort();
    this.origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [PROGRAM], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, E2E_CODE_API_PORT: String(port) },
    });
    this.child = child;
    await Promise.race([
      once(createInterface({ input: child.stdout }), 'line'),
      once(child, 'exit').then(() => {
        throw new Error('The code service exited early');
      }),
    ]);
    return `${this.origin}/v1`;
  }

  /** The names of the files that each execution got, oldest first. */
  async inputs(): Promise<string[][]> {
    const seen = await (await fetch(`${this.origin}/__debug/uploads`)).json();
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    return list(at(seen, 'execs')).map((exec) => list(at(exec, 'fileNames')).map(String));
  }

  async stop(): Promise<void> {
    if (!this.child || this.child.exitCode != null) return;
    const ended = once(this.child, 'exit');
    this.child.kill();
    await ended;
  }
}
