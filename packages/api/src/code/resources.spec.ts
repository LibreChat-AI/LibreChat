import {
  COMMAND_RESULT_MARKER,
  COMMAND_RESULT_TRAILER,
  codeEnvironmentAdmissionSchema,
} from 'librechat-data-provider';
import type { WorkspaceExecuteCommandRequest, WorkspaceReadRequest } from './workspace';
import type { CodeBridgeFetch } from './bridge';
import { formatDuration, formatMemory, isCommandResources } from './resources';
import { executeWorkspaceTool, WorkspaceToolHttpError } from './workspace';
import { createAttachedWorkspaceBashTool } from './command';

const HEADER = 'X-LibreChat-Workspace-Result-Features';
const command: WorkspaceExecuteCommandRequest = {
  protocolVersion: 1,
  operation: 'execute_command',
  workspaceId: 'root',
  command: 'npm test',
  timeoutMs: 60_000,
};
const read: WorkspaceReadRequest = {
  protocolVersion: 1,
  operation: 'read_file',
  workspaceId: 'root',
  path: 'README.md',
};
const commandResult = {
  protocolVersion: 1,
  operation: 'execute_command',
  workspaceId: 'root',
  exitCode: 0,
  stdout: 'ready\n',
  stderr: '',
  truncated: false,
  timedOut: false,
};
const json = (value: object, status = 200) => new Response(JSON.stringify(value), { status });
const sync = { baseURL: 'https://code.example/v1', authHeaders: () => ({ Authorization: 'x' }) };

describe('isCommandResources', () => {
  it.each([
    [{}],
    [{ durationMs: 0 }],
    [{ durationMs: 4210, cpuMs: 3890, peakMemoryBytes: 2 ** 40, oomKilled: true }],
    [{ oomKilled: false }],
    [{ durationMs: 12, ioBytes: 99, note: 'added by a newer worker' }],
  ])('accepts %j', (value) => {
    expect(isCommandResources(value)).toBe(true);
  });

  it.each([
    [null],
    ['resources'],
    [[]],
    [{ durationMs: -1 }],
    [{ durationMs: 1.5 }],
    [{ cpuMs: '3' }],
    [{ peakMemoryBytes: Number.MAX_SAFE_INTEGER + 1 }],
    [{ oomKilled: 'true' }],
    [{ oomKilled: null }],
    [{ durationMs: null }],
  ])('refuses %j', (value) => {
    expect(isCommandResources(value)).toBe(false);
  });
});

describe('figures shown to the model', () => {
  it.each([
    [0, '0 ms'],
    [850, '850 ms'],
    [1000, '1 s'],
    [12_340, '12.3 s'],
    [59_960, '1m 0s'],
    [300_000, '5m 0s'],
    [301_499, '5m 1s'],
    [3_720_000, '1h 2m'],
  ])('writes %d ms as %s', (durationMs, text) => {
    expect(formatDuration(durationMs)).toBe(text);
  });

  it.each([
    [0, '0 KB'],
    [655_360, '640 KB'],
    [536_870_912, '512 MB'],
    [3_328_599_654, '3.1 GB'],
  ])('writes %d bytes as %s', (bytes, text) => {
    expect(formatMemory(bytes)).toBe(text);
  });
});

describe('asking Code API for resources', () => {
  test('a synchronous command names the field it accepts, and other operations do not', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(json(commandResult))
      .mockResolvedValueOnce(
        json({ ...read, content: 'hello', startLine: 1, endLine: 1, truncated: false }),
      );
    await executeWorkspaceTool({ ...sync, request: command, fetchImpl });
    await executeWorkspaceTool({ ...sync, request: read, fetchImpl });

    const [commandHeaders, readHeaders] = fetchImpl.mock.calls.map(([, init]) => init.headers);
    expect(commandHeaders[HEADER]).toBe('resources');
    expect(commandHeaders.Authorization).toBe('x');
    expect(HEADER in readHeaders).toBe(false);
  });

  test('a durable command names it on the submission and on every poll', async () => {
    const requestId = 'durable-request-000001';
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(json({ durableWorkspaceRequests: 1 }))
      .mockResolvedValueOnce(json({ requestId, state: 'queued' }, 202))
      .mockResolvedValueOnce(
        json({
          requestId,
          state: 'completed',
          result: { ...commandResult, resources: { durationMs: 40 } },
        }),
      );
    const result = await executeWorkspaceTool({
      ...sync,
      request: command,
      requestId,
      maxQueueWaitMs: 1000,
      admission: codeEnvironmentAdmissionSchema.parse({
        durableRequests: true,
        pollIntervalMs: 100,
      }),
      fetchImpl,
    });

    expect(result).toEqual({ ...commandResult, resources: { durationMs: 40 } });
    expect(fetchImpl.mock.calls.map(([, init]) => [init.method, init.headers[HEADER]])).toEqual([
      ['GET', 'resources'],
      ['POST', 'resources'],
      ['GET', 'resources'],
    ]);
  });
});

describe('a command result that carries resources', () => {
  const settle = (resources: object) =>
    executeWorkspaceTool({
      ...sync,
      request: command,
      fetchImpl: jest.fn().mockResolvedValueOnce(json({ ...commandResult, resources })),
    });

  test('is returned with them, whatever else a newer worker added', async () => {
    const resources = { durationMs: 4210, cpuMs: 3890, peakMemoryBytes: 1024, oomKilled: false };
    await expect(settle(resources)).resolves.toEqual({ ...commandResult, resources });
    await expect(settle({ durationMs: 5, ioBytes: 7 })).resolves.toMatchObject({
      resources: { durationMs: 5 },
    });
  });

  test('is refused when a known figure is malformed', async () => {
    const error = await settle({ durationMs: '5' }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(WorkspaceToolHttpError);
    expect(error).toMatchObject({ reason: 'invalid' });
  });
});

describe('what the model reads about a command', () => {
  const START = '[starting directory: "workspace/"]\nstdout:\nready\n\n';
  const OUT_OF_MEMORY =
    '\nThe machine ran out of memory and stopped this command. Before retrying, reduce its memory use, for example with fewer parallel jobs, and check for partial side effects.';
  const TIMED_OUT =
    '\nCommand reached timeoutMs: 30000. Before retrying, check for partial side effects. Set timeoutMs explicitly up to 30000 milliseconds, or use run_in_background: true if available. Background execution uses the same timeout ceiling.';

  async function run(overrides: object, command = 'npm test'): Promise<string> {
    const fetchImpl: CodeBridgeFetch = jest.fn(async () =>
      json({ ...commandResult, ...overrides }),
    );
    const bashTool = createAttachedWorkspaceBashTool({
      baseUrl: 'https://code.example/v1',
      authHeaders: () => ({}),
      workspaceId: 'root',
      fetchImpl,
    });
    const [content] = await bashTool.func({ command }, undefined, {});
    return content;
  }

  const killed = { exitCode: null, signal: 'SIGKILL' };
  const measured = { durationMs: 4210, cpuMs: 3890, peakMemoryBytes: 3_328_599_654 };

  it.each([
    ['a command that ran to the end', {}, '[exit code: 0]'],
    ['a command that failed', { exitCode: 2 }, '[exit code: 2]'],
    ['a killed command', killed, '[terminated by SIGKILL]'],
    ['a shell whose child was killed', { exitCode: 137 }, '[exit code: 137]'],
    [
      'a timed out command',
      { ...killed, timedOut: true },
      `[terminated by SIGKILL][timed out]${TIMED_OUT}`,
    ],
    [
      'a truncated timed out command',
      { exitCode: null, timedOut: true, truncated: true },
      `[timed out][output truncated]${TIMED_OUT}`,
    ],
  ])('%s reads as it always has, measured or not', async (_case, outcome, ending) => {
    expect(await run(outcome)).toBe(START + ending);
    if ('timedOut' in outcome) return;
    expect(await run({ ...outcome, resources: { ...measured, oomKilled: false } })).toBe(
      START + ending,
    );
    expect(await run({ ...outcome, resources: { durationMs: 12 } })).toBe(START + ending);
  });

  test('a memory kill replaces the bare signal and gives the peak when it is known', async () => {
    expect(await run({ ...killed, resources: { ...measured, oomKilled: true } })).toBe(
      `${START}[killed: out of memory, peak memory about 3.1 GB]${OUT_OF_MEMORY}`,
    );
    expect(await run({ ...killed, resources: { oomKilled: true } })).toBe(
      `${START}[killed: out of memory]${OUT_OF_MEMORY}`,
    );
  });

  test('a memory kill reported by the shell as exit code 137 keeps the code', async () => {
    expect(
      await run({ exitCode: 137, truncated: true, resources: { ...measured, oomKilled: true } }),
    ).toBe(
      `${START}[exit code: 137][killed: out of memory, peak memory about 3.1 GB][output truncated]${OUT_OF_MEMORY}`,
    );
  });

  /** What the shared rule reads, in the order of its groups. */
  function read(output: string): Array<string | undefined> {
    const endings = COMMAND_RESULT_TRAILER.exec(output)?.[1].match(COMMAND_RESULT_MARKER) ?? [];
    const groups = endings.map((ending) => new RegExp(COMMAND_RESULT_MARKER.source).exec(ending));
    return [1, 2, 3, 4, 5].map((group) => groups.find((match) => match?.[group])?.[group]);
  }

  describe.each([
    ['nothing measured', undefined, false],
    ['a run time', { durationMs: 300_000 }, false],
    ['a memory kill', { oomKilled: true }, true],
    ['a memory kill and its peak', { ...measured, oomKilled: true }, true],
  ])('with %s, the shared rule reads each ending', (_case, resources, memory) => {
    it.each([
      { exitCode: 0, signal: undefined, timedOut: false, truncated: false },
      { exitCode: 137, signal: undefined, timedOut: false, truncated: true },
      { exitCode: null, signal: 'SIGKILL', timedOut: false, truncated: false },
      { exitCode: null, signal: 'SIGKILL', timedOut: true, truncated: true },
      { exitCode: null, signal: undefined, timedOut: true, truncated: false },
    ])('%j', async (outcome) => {
      const expected = [
        outcome.exitCode?.toString(),
        memory ? undefined : outcome.signal,
        memory ? 'killed: out of memory' : undefined,
        outcome.timedOut ? 'timed out' : undefined,
        outcome.truncated ? 'output truncated' : undefined,
      ];
      expect(read(await run({ ...outcome, resources }))).toEqual(expected);
      expect(read(await run({ ...outcome, resources }, 'cd api && npm test'))).toEqual(expected);
    });
  });

  test('a timeout says how long the command ran when that is known', async () => {
    expect(
      await run({ ...killed, timedOut: true, resources: { ...measured, durationMs: 300_000 } }),
    ).toBe(`${START}[terminated by SIGKILL][timed out after 5m 0s]${TIMED_OUT}`);
    expect(await run({ exitCode: null, timedOut: true, resources: { cpuMs: 3 } })).toBe(
      `${START}[timed out]${TIMED_OUT}`,
    );
  });
});
