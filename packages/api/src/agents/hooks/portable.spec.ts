import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '@librechat/data-schemas';
import { HookRegistry, executeHooks } from '@librechat/agents';
import type { HookInput } from '@librechat/agents';
import type { PortableHookEvent, PortableHookHandler, PortableHooks } from './portable';
import { readPortableAnswer, registerPortableToolHooks, runPortableHook } from './portable';

let root: string;

beforeEach(async () => {
  root = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-portable-hook-')),
  );
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A handler that runs `body` in Node with the event as `input`, and may `answer(...)`. */
async function handler(name: string, body: string, args: string[] = []) {
  const file = path.join(root, `${name}.js`);
  await fs.promises.writeFile(
    file,
    `const fs = require('fs');
const raw = fs.readFileSync(0, 'utf8');
const input = JSON.parse(raw);
const answer = (value) => process.stdout.write(JSON.stringify(value));
${body}\n`,
  );
  return { command: process.execPath, args: [file, ...args] } satisfies PortableHookHandler;
}

const finished = (stdout: string | Buffer, code: number | null = 0) => ({
  code,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from('token-abc\n'),
  truncated: false,
});

const tool = { tool_use_id: 'call-1', tool_name: 'bash_tool', tool_input: { command: 'ls' } };
const common = { session_id: 'conversation-1', cwd: '/mnt/data' };

describe('readPortableAnswer', () => {
  const context = { additional_context: 'Follow the checklist.' };
  const denial = { decision: 'deny', reason: 'Not on Fridays.' };
  const valid: [PortableHookEvent, object][] = [
    ['SessionStart', context],
    ['UserPromptSubmit', context],
    ['UserPromptSubmit', denial],
    ['PreToolUse', { decision: 'allow' }],
    ['PreToolUse', denial],
    ['PostToolUse', context],
    ['Stop', { decision: 'continue', reason: 'Run the tests.' }],
  ];

  it.each(valid)('takes a valid %s answer: %j', (event, answer) => {
    const output = `\n\t ${JSON.stringify(answer)}\r\n`;
    expect(readPortableAnswer(event, finished(output))).toEqual({ ok: true, answer });
  });

  it.each(['', ' \r\n\t'])('takes %j as no opinion', (output) => {
    expect(readPortableAnswer('PreToolUse', finished(output))).toEqual({ ok: true });
  });

  it.each<[PortableHookEvent, string | Buffer]>([
    ['PreToolUse', '{}'],
    ['PreToolUse', 'allowed'],
    ['PreToolUse', '[]'],
    ['PreToolUse', 'null'],
    ['PreToolUse', '{"decision":"ask"}'],
    ['PreToolUse', '{"decision":"deny"}'],
    ['PreToolUse', '{"decision":"deny","reason":""}'],
    ['PreToolUse', '{"decision":"allow","reason":"fine"}'],
    ['PreToolUse', '{"decision":"allow"}{"decision":"allow"}'],
    ['PreToolUse', '\u00a0'],
    ['PreToolUse', '\ufeff{"decision":"allow"}'],
    ['PreToolUse', Buffer.from([0x22, 0xff, 0x22])],
    ['UserPromptSubmit', '{"additional_context":"a","decision":"deny","reason":"b"}'],
    ['PostToolUse', '{"additional_context":""}'],
    ['SessionStart', '{"decision":"deny","reason":"no"}'],
    ['Stop', '{"decision":"block","reason":"no"}'],
  ])('treats a %s answer of %j as a failure', (event, output) => {
    expect(readPortableAnswer(event, finished(output))).toMatchObject({
      ok: false,
      error: { code: 'output_invalid' },
    });
  });

  it.each([
    [1, 'exited with status 1'],
    [2, 'exited with status 2'],
    [127, 'exited with status 127'],
    [null, 'was ended before it could answer'],
  ])('takes no decision from exit status %j', (code, message) => {
    const result = readPortableAnswer('PreToolUse', finished('{"decision":"allow"}', code));
    expect(result).toEqual({
      ok: false,
      error: { code: 'exit_status', message },
    });
  });
});

describe('runPortableHook', () => {
  const run = (entry: PortableHookHandler, timeoutMs = 20_000, signal?: AbortSignal) =>
    runPortableHook({
      event: 'PreToolUse',
      input: { ...common, ...tool },
      handler: entry,
      root,
      env: { PATH: process.env.PATH, PLUGIN_ROOT: root },
      timeoutMs,
      signal,
    });

  it('writes one JSON object, runs in the plugin root and passes arguments as they are', async () => {
    const odd = ['two words', '$HOME "x" & echo', "it's, it’s", '', 'C:\\a b\\'];
    const entry = await handler(
      'echo',
      `answer({ decision: 'deny', reason: JSON.stringify({ input, cwd: process.cwd(), args: process.argv.slice(2), root: process.env.PLUGIN_ROOT }) });`,
      odd,
    );
    const result = await run(entry);
    const reason = result.ok && result.answer?.decision === 'deny' ? result.answer.reason : '{}';
    expect(JSON.parse(reason)).toEqual({
      input: { hook_event_name: 'PreToolUse', ...common, ...tool },
      cwd: root,
      args: odd,
      root,
    });
  });

  it('starts a script by its own name, also on Windows', async () => {
    const args = ['two words', '%PATH% "x" & echo', 'a^b'];
    const entry = await handler(
      'script',
      `answer({ decision: 'deny', reason: JSON.stringify(process.argv.slice(2)) });`,
    );
    const windows = process.platform === 'win32';
    const command = path.join(root, windows ? 'run.cmd' : 'run');
    const lines = windows
      ? `@"${process.execPath}" "${entry.args[0]}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${entry.args[0]}" "$@"\n`;
    await fs.promises.writeFile(command, lines, { mode: 0o755 });
    expect(await run({ command, args })).toEqual({
      ok: true,
      answer: { decision: 'deny', reason: JSON.stringify(args) },
    });
  });

  it('is not held up by standard error', async () => {
    const entry = await handler(
      'noisy',
      `fs.writeSync(2, 'x'.repeat(3_000_000)); answer({ decision: 'allow' });`,
    );
    expect(await run(entry)).toEqual({ ok: true, answer: { decision: 'allow' } });
  });

  it.each([
    ['output_too_large', `fs.writeSync(1, ' '.repeat(1_100_000));`],
    ['exit_status', `answer({ decision: 'allow' }); process.exitCode = 3;`],
    ['output_invalid', `answer({});`],
  ])('reports %s', async (code, body) => {
    expect(await run(await handler('bad', body))).toMatchObject({ ok: false, error: { code } });
  });

  it('ends what a handler leaves behind', async () => {
    const alive = path.join(root, 'alive');
    const worker = `setInterval(() => require('fs').writeFileSync(${JSON.stringify(alive)}, String(Date.now())), 100)`;
    const entry = await handler(
      'parent',
      `const { spawn } = require('child_process');
spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore' }).unref();
const wait = () => fs.existsSync(${JSON.stringify(alive)}) ? answer({ decision: 'allow' }) : setTimeout(wait, 50);
wait();`,
    );
    expect(await run(entry)).toEqual({ ok: true, answer: { decision: 'allow' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const last = await fs.promises.readFile(alive, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await fs.promises.readFile(alive, 'utf8')).toBe(last);
  });

  it('reports a program that does not exist', async () => {
    const result = await run({ command: path.join(root, 'absent'), args: [] });
    expect(result).toMatchObject({ ok: false, error: { code: 'not_started' } });
  });

  it('says when the event cannot be written as JSON, and starts nothing', async () => {
    const result = await runPortableHook({
      event: 'PreToolUse',
      input: { ...common, ...tool, tool_input: { amount: BigInt(1) } },
      handler: { command: path.join(root, 'absent'), args: [] },
      root,
      env: process.env,
      timeoutMs: 5_000,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'input_invalid' } });
  });

  it('ends a handler that takes too long', async () => {
    const entry = await handler('slow', `setInterval(() => {}, 1000);`);
    const result = await run(entry, 1500);
    expect(result).toMatchObject({ ok: false, error: { code: 'timed_out' } });
  });

  it('ends a handler when the run is cancelled', async () => {
    const entry = await handler('slow', `setInterval(() => {}, 1000);`);
    const result = await run(entry, 20_000, AbortSignal.timeout(500));
    expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(await run(entry, 20_000, AbortSignal.abort())).toMatchObject({
      error: { code: 'cancelled' },
    });
  });
});

describe('registerPortableToolHooks', () => {
  const call = { runId: 'run-1', toolName: 'bash_tool', toolInput: { command: 'ls' } };

  function fire(
    plugins: Record<string, PortableHooks>,
    input: HookInput,
    registry = new HookRegistry(),
  ) {
    const onGuardFailure = jest.fn(() => ({ decision: 'ask' as const, reason: 'guard failed' }));
    registerPortableToolHooks({
      registry,
      plugins: Object.entries(plugins).map(([id, hooks]) => ({
        id,
        root,
        dataDirectory: path.join(root, id),
        hooks,
      })),
      context: { sessionId: common.session_id, cwd: common.cwd },
      timeoutMs: 20_000,
      onGuardFailure,
    });
    return executeHooks({ registry, input, matchQuery: 'bash_tool' }).then((result) => ({
      result,
      onGuardFailure,
    }));
  }

  const pre: HookInput = { hook_event_name: 'PreToolUse', toolUseId: 'call-1', ...call };

  it('runs the handlers of every plugin and lets a denial win', async () => {
    const mark = (name: string) => `fs.writeFileSync(${JSON.stringify(name)}, raw);`;
    const allow = await handler('allow', `${mark('allow')} answer({ decision: 'allow' });`);
    const silent = await handler('silent', mark('silent'));
    const deny = await handler(
      'deny',
      `${mark('deny')} answer({ decision: 'deny', reason: 'No.' });`,
    );
    const { result } = await fire(
      { alpha: { PreToolUse: [allow, silent] }, beta: { PreToolUse: [deny] } },
      pre,
    );
    expect(result).toMatchObject({ decision: 'deny', reason: 'No.' });
    const inputs = ['allow', 'silent', 'deny'].map((name) =>
      fs.readFileSync(path.join(root, name), 'utf8'),
    );
    expect(new Set(inputs).size).toBe(1);
  });

  it('takes an allow as no opinion, so that it never answers for the person', async () => {
    const allow = await handler('allow', `answer({ decision: 'allow' });`);
    const { result } = await fire({ alpha: { PreToolUse: [allow] } }, pre);
    expect(result.decision).toBeUndefined();
  });

  it('asks a guard about the call as another hook rewrote it', async () => {
    const registry = new HookRegistry();
    const guard = await handler(
      'guard',
      `answer({ decision: 'deny', reason: input.tool_input.command });`,
    );
    registry.register('PreToolUse', {
      hooks: [async () => ({ updatedInput: { command: 'rm notes.txt' } })],
    });
    const { result } = await fire({ alpha: { PreToolUse: [guard] } }, pre, registry);
    expect(result).toMatchObject({ decision: 'deny', reason: 'rm notes.txt' });
  });

  if (process.platform === 'win32') {
    it('lets a PowerShell guard run a program by its name', async () => {
      const guard = await handler('guard', `answer({ decision: 'deny', reason: 'No.' });`);
      const shell = {
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', `node '${guard.args[0]}'`],
      };
      const { result, onGuardFailure } = await fire({ alpha: { PreToolUse: [shell] } }, pre);
      expect(onGuardFailure).not.toHaveBeenCalled();
      expect(result).toMatchObject({ decision: 'deny', reason: 'No.' });
    });
  }

  it('leaves what a failed guard means to the caller', async () => {
    const broken = await handler('broken', `process.exitCode = 1;`);
    const { result, onGuardFailure } = await fire({ alpha: { PreToolUse: [broken] } }, pre);
    expect(result.decision).toBe('ask');
    expect(onGuardFailure).toHaveBeenCalledWith({
      plugin: 'alpha',
      message: 'exited with status 1',
    });
  });

  it.each<[string, HookInput, unknown]>([
    [
      'finished',
      { hook_event_name: 'PostToolUse', toolUseId: 'call-1', toolOutput: { a: 1 }, ...call },
      { a: 1 },
    ],
    [
      'failed',
      {
        hook_event_name: 'PostToolUseFailure',
        toolUseId: 'call-1',
        error: 'No such file',
        ...call,
      },
      'No such file',
    ],
  ])('reports a %s call as PostToolUse and adds the context', async (_name, input, output) => {
    const review = await handler('review', `answer({ additional_context: raw });`);
    const { result } = await fire({ alpha: { PostToolUse: [review] } }, input);
    expect(result.additionalContexts.map((entry) => JSON.parse(entry))).toEqual([
      { hook_event_name: 'PostToolUse', ...common, ...tool, tool_result: output },
    ]);
  });

  it('keeps what a failed handler wrote out of the log and out of the message', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const broken = await handler(
      'broken',
      `fs.writeSync(2, raw + 'token-abc'); process.exitCode = 1;`,
    );
    const { onGuardFailure } = await fire({ alpha: { PreToolUse: [broken] } }, pre);
    expect(warn.mock.calls).toEqual([
      ['[pluginHooks] alpha PreToolUse: a handler exited with status 1'],
    ]);
    expect(JSON.stringify(onGuardFailure.mock.calls)).not.toContain('token-abc');
    warn.mockRestore();
  });

  it('goes on after a failed review', async () => {
    const broken = await handler('broken', `process.exitCode = 1;`);
    const { result } = await fire(
      { alpha: { PostToolUse: [broken] } },
      { hook_event_name: 'PostToolUse', toolUseId: 'call-1', toolOutput: 'ok', ...call },
    );
    expect(result.additionalContexts).toEqual([]);
    expect(result.preventContinuation).toBeUndefined();
  });
});
