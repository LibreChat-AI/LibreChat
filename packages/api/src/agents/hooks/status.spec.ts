import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '@librechat/data-schemas';
import type { HookOutput } from '@librechat/agents';
import { createCommandExecutor } from './executor';
import { PluginHookFailure } from './guard';

/** PowerShell reads every module on the machine to look for a program that is not there. */
const LIMIT = 110_000;
jest.setTimeout(LIMIT + 10_000);

const windows = process.platform === 'win32';
/** Bash and PowerShell read it the same way. */
const BLOCKS = 'node -e "console.error(5); process.exit(2)"';

describe('the exit status of a hook', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.promises.realpath(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lc-hook-status-')),
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    return fs.promises.rm(root, { recursive: true, force: true });
  });

  const run = async (command: string): Promise<HookOutput> =>
    createCommandExecutor({ pluginRoot: root, pluginData: root }).execute(
      {
        pluginId: 'guard',
        sourceEvent: 'PreToolUse',
        targetEvent: 'PreToolUse',
        groupIndex: 0,
        handlerIndex: 0,
        handler: { type: 'command', command, commandWindows: command },
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run-1',
          toolName: 'write_file',
          toolInput: {},
          toolUseId: 'call-1',
        },
        payload: { hook_event_name: 'PreToolUse', session_id: 'chat-1', run_id: 'run-1' },
      },
      AbortSignal.timeout(LIMIT),
    );

  it.each([
    ['its last program', BLOCKS],
    ['a program before a comment', `${BLOCKS} # checked`],
    ['a program after another one', `node -e "process.exit(0)"; ${BLOCKS}`],
    ['a program after one that is not there', `no-such-program-anywhere; ${BLOCKS}`],
    ['a program whose errors go to its output', `${BLOCKS} 2>&1`],
    ...(windows
      ? [
          ['a program that reads a pipe', `$input | ${BLOCKS}`],
          ['a program in a named block', `end { ${BLOCKS} }`],
          ['a program in the only block', `process { ${BLOCKS} }`],
          ['a program in a branch', `if ($true) { no-such-program-anywhere; ${BLOCKS} }`],
        ]
      : []),
  ])('is that of %s', async (_name, command) => {
    await expect(run(command)).resolves.toMatchObject({ decision: 'deny' });
  });

  const recovers = 'node -e "process.exit(2)"; echo "{}"';
  it.each([
    ['a command', recovers],
    ...(windows ? [['a named block', `end { ${recovers} }`]] : []),
  ])('is not that of an earlier program in %s', async (_name, command) => {
    await expect(run(command)).resolves.toEqual({});
  });

  const failing: [name: string, command: string, status: number][] = [
    ['is not there', 'no-such-program-anywhere', 127],
    [
      'is not there, after one that failed',
      'node -e "process.exit(2)"; no-such-program-anywhere',
      127,
    ],
    ['fails', 'cat no-such-file', 1],
    ['fails after a program that failed', 'node -e "process.exit(2)"; cat no-such-file', 1],
    ['fails after one that worked', 'echo "{}"; cat no-such-file', 1],
  ];
  if (windows) {
    failing.push(
      ['fails with a command in its arguments', 'Get-Item (Join-Path . no-such-file)', 1],
      ['writes an error', 'Write-Error "no"', 1],
      ['fails in a named block', 'end { cat no-such-file }', 1],
      ['fails in a catch', 'try { throw 1 } catch { cat no-such-file }', 1],
      [
        'fails where PowerShell looks for no modules',
        "$global:PSModuleAutoLoadingPreference = 'None'; cat no-such-file",
        1,
      ],
    );
  }
  it.each(failing)('is an error when the last command %s', async (_name, command, status) => {
    await expect(run(command)).rejects.toEqual(
      new PluginHookFailure(`exited with status ${status}`),
    );
  });

  it.each([
    ['an earlier command failed', 'cat no-such-file; echo "{}"'],
    ['an earlier program is not there', 'no-such-program-anywhere; echo "{}"'],
    ['the last program writes to its error output', 'node -e "console.error(5)"'],
    ...(windows
      ? [
          ['a catch handles the failure', 'try { cat no-such-file -ErrorAction Stop } catch { }'],
          ['the last statement does nothing', 'cat no-such-file; if ($false) { }'],
          ['a program writes errors to its output', '$null = node -e "console.error(5)" 2>&1'],
        ]
      : [['an or handles the failure', 'cat no-such-file || true']]),
  ])('is no error when %s', async (_name, command) => {
    const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    await expect(run(command)).resolves.toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });
});
