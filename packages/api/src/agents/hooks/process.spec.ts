import { runProcess } from './process';

const GRACE_MS = 300;
const HELD_MS = 15_000;

describe('runProcess', () => {
  it('goes on although a child outside the process tree keeps the output open', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${HELD_MS})'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      child.unref();
      process.stdout.write('done');
    `;
    const started = Date.now();
    const result = await runProcess({
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      input: '',
      signal: new AbortController().signal,
      killGraceMs: GRACE_MS,
    });

    expect(result).toMatchObject({ code: 0, truncated: false });
    expect(result.stdout.toString()).toBe('done');
    expect(Date.now() - started).toBeLessThan(HELD_MS / 2);
  });
});
