import { codeEnvironmentAdmissionSchema } from 'librechat-data-provider';
import type { WorkspaceExecuteCommandRequest, WorkspaceToolResult } from './workspace';
import { executeWorkspaceTool, workspaceErrorKind, WorkspaceToolHttpError } from './workspace';
import { describeCommandFailure, readCommandFailure } from './failure';

const command: WorkspaceExecuteCommandRequest = {
  protocolVersion: 1,
  operation: 'execute_command',
  workspaceId: 'root',
  command: 'npm test',
  timeoutMs: 60_000,
};
const json = (value: object, status = 200) => new Response(JSON.stringify(value), { status });
const REJECTED =
  'Workspace tool request rejected (upstreamStatus: 503) (upstreamCode: COMMAND_UNAVAILABLE)';
const WORKER_TEXT = 'spawn bwrap ENOSPC: private worker text';

async function rejection(call: Promise<WorkspaceToolResult>): Promise<WorkspaceToolHttpError> {
  const error = await call.then(
    () => undefined,
    (caught: Error) => caught,
  );
  if (!(error instanceof WorkspaceToolHttpError)) throw new Error('The call was not rejected');
  return error;
}

describe('readCommandFailure', () => {
  test('keeps a known reason and a known cause, and nothing else the worker sent', () => {
    expect(
      readCommandFailure({
        stage: 'dispatch',
        reason: 'executor_rejected',
        osCode: 'ENOSPC',
        nodeCode: 'ERR_SYSTEM_ERROR',
        errorName: 'SystemError',
        message: WORKER_TEXT,
      }),
    ).toEqual({ reason: 'executor_rejected', osCode: 'ENOSPC' });
  });

  test('leaves out a cause it has no sentence for', () => {
    expect(readCommandFailure({ reason: 'executor_lost', osCode: 'ECONNRESET' })).toEqual({
      reason: 'executor_lost',
    });
    expect(readCommandFailure({ reason: 'startup_failed', osCode: 'toString' })).toEqual({
      reason: 'startup_failed',
    });
    expect(readCommandFailure({ reason: 'startup_failed', osCode: 28 })).toEqual({
      reason: 'startup_failed',
    });
  });

  it.each([
    [undefined],
    [null],
    ['startup_failed'],
    [[]],
    [{}],
    [{ reason: 'made_up' }],
    [{ reason: 'constructor' }],
    [{ reason: 7 }],
    [{ osCode: 'ENOSPC' }],
  ])('drops %j', (value) => {
    expect(readCommandFailure(value)).toBeUndefined();
  });
});

describe('describeCommandFailure', () => {
  it.each([
    'workspace_busy',
    'capacity_exhausted',
    'allocation_failed',
    'startup_failed',
    'prerequisite_failed',
    'credential_failed',
    'wrapping_failed',
    'executor_rejected',
    'executor_unavailable',
    'executor_lost',
    'send_failed',
    'rpc_timeout',
    'cleanup_failed',
  ])('has a sentence for every reason a worker gives: %s', (reason) => {
    const failure = readCommandFailure({ reason });
    if (failure == null) throw new Error(`${reason} is not recognized`);
    expect(describeCommandFailure(failure)).toMatch(/^The [^\n]{20,200}\.$/);
  });

  it.each([
    ['ENOSPC', 'The disk of the machine is full.'],
    ['EDQUOT', 'The disk of the machine is full.'],
    ['ENOMEM', 'The machine is out of memory.'],
    ['EAGAIN', 'The machine has run out of processes, open files or buffers.'],
    ['EMFILE', 'The machine has run out of processes, open files or buffers.'],
    ['ENFILE', 'The machine has run out of processes, open files or buffers.'],
    ['ENOBUFS', 'The machine has run out of processes, open files or buffers.'],
    ['ENOENT', 'A program or directory it needs is missing on the machine.'],
    ['ENOEXEC', 'A program or directory it needs is missing on the machine.'],
    ['EACCES', 'The machine denied permission.'],
    ['EPERM', 'The machine denied permission.'],
    ['EROFS', 'The filesystem of the machine is read-only.'],
    ['EIO', 'The disk of the machine reported an I/O error.'],
    [
      'E2BIG',
      'The command and its environment are too large to start. Shorten the command or move its input into a file.',
    ],
  ])('adds the cause for %s', (osCode, cause) => {
    const failure = readCommandFailure({ reason: 'executor_rejected', osCode });
    if (failure == null) throw new Error(`${osCode} is not recognized`);
    expect(describeCommandFailure(failure)).toBe(
      `The command sandbox could not run the command. ${cause}`,
    );
  });

  test('tells the model when the outcome of the command is unknown', () => {
    expect(describeCommandFailure({ reason: 'executor_lost' })).toBe(
      'The command sandbox stopped while handling the command, so its outcome is unknown. Check for partial side effects before retrying.',
    );
    expect(describeCommandFailure({ reason: 'capacity_exhausted' })).toBe(
      'The machine has no free command sandbox, so the command was not started. Retry once other commands have finished.',
    );
  });
});

describe('a rejected command', () => {
  const sync = (body: object) =>
    rejection(
      executeWorkspaceTool({
        baseURL: 'https://code.example/v1',
        authHeaders: () => ({}),
        request: command,
        fetchImpl: jest.fn().mockResolvedValueOnce(json(body, 503)),
      }),
    );

  test('is explained in host words, without the text of the worker', async () => {
    const error = await sync({
      error: WORKER_TEXT,
      code: 'COMMAND_UNAVAILABLE',
      commandFailure: { stage: 'dispatch', reason: 'executor_rejected', osCode: 'ENOSPC' },
    });
    expect(error).toMatchObject({
      message: `${REJECTED}. The command sandbox could not run the command. The disk of the machine is full.`,
      commandFailure: { reason: 'executor_rejected', osCode: 'ENOSPC' },
      upstreamCode: 'COMMAND_UNAVAILABLE',
    });
    expect(error.message).not.toContain('bwrap');
    expect(workspaceErrorKind(error)).toBe('environment');
  });

  test('reads as it always has without a failure it recognizes', async () => {
    for (const commandFailure of [undefined, { reason: 'made_up' }, WORKER_TEXT]) {
      const error = await sync({ error: WORKER_TEXT, code: 'COMMAND_UNAVAILABLE', commandFailure });
      expect(error.message).toBe(REJECTED);
      expect(error).toMatchObject({ commandFailure: undefined });
    }
  });

  describe('through a durable request', () => {
    const requestId = 'durable-request-000001';
    const durable = (error: object) =>
      rejection(
        executeWorkspaceTool({
          baseURL: 'https://code.example/v1',
          authHeaders: () => ({}),
          request: command,
          requestId,
          maxQueueWaitMs: 1000,
          admission: codeEnvironmentAdmissionSchema.parse({
            durableRequests: true,
            pollIntervalMs: 100,
          }),
          fetchImpl: jest
            .fn()
            .mockResolvedValueOnce(json({ durableWorkspaceRequests: 1 }))
            .mockResolvedValueOnce(json({ requestId, state: 'failed', error }, 202)),
        }),
      );

    test('is explained the same way', async () => {
      const error = await durable({
        code: 'COMMAND_UNAVAILABLE',
        message: WORKER_TEXT,
        commandFailure: { stage: 'allocation', reason: 'capacity_exhausted', osCode: 'EAGAIN' },
      });
      expect(error).toMatchObject({
        message: `${REJECTED}. The machine has no free command sandbox, so the command was not started. Retry once other commands have finished. The machine has run out of processes, open files or buffers.`,
        upstreamBody: JSON.stringify({
          code: 'COMMAND_UNAVAILABLE',
          commandFailure: { reason: 'capacity_exhausted', osCode: 'EAGAIN' },
        }),
      });
    });

    test('keeps no failure for a code it remaps or a reason it does not know', async () => {
      await expect(
        durable({ code: 'UNKNOWN_PROVIDER_CODE', commandFailure: { reason: 'startup_failed' } }),
      ).resolves.toMatchObject({
        message:
          'Workspace tool request rejected (upstreamStatus: 422) (upstreamCode: WORKSPACE_TOOL_REJECTED)',
        upstreamBody: JSON.stringify({ code: 'WORKSPACE_TOOL_REJECTED' }),
      });
      await expect(
        durable({ code: 'COMMAND_UNAVAILABLE', commandFailure: { reason: WORKER_TEXT } }),
      ).resolves.toMatchObject({
        message: REJECTED,
        upstreamBody: JSON.stringify({ code: 'COMMAND_UNAVAILABLE' }),
      });
    });
  });
});
