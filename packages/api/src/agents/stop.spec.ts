import { setPiiRegexProgramSizer } from 'librechat-data-provider';
import type { AbortResult, SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { StopGenerationDeps, StopGenerationInput } from './stop';
import type { GenerationJob } from '~/types/stream';
import {
  canStopGeneration,
  deriveNewConversationId,
  findNewChatRun,
  isValidClientRequestId,
  resolveNewChatAbortTarget,
  stopGeneration,
  toStopResponse,
} from './stop';
import { getPiiRegexProgramSize } from '~/protection/programSize';
import { admitChatTurn } from './chat/admission';

describe('toStopResponse', () => {
  const at = (protocol: number, legacy: boolean) => ({ streamId: 's1', protocol, legacy });

  it('answers a stop with the steers to restore, and a v1 persistence failure as a retry', () => {
    const steers = [{ id: 'x' }] as never;
    expect(
      toStopResponse(
        { ok: true, value: { streamId: 's1', persistenceFailed: false, pendingSteers: steers } },
        at(2, false),
      ),
    ).toEqual({
      status: 200,
      body: { success: true, aborted: 's1', generationProtocolVersion: 2, pendingSteers: steers },
    });
    expect(
      toStopResponse({ ok: true, value: { streamId: 's1', persistenceFailed: true } }, at(1, true)),
    ).toEqual({
      status: 409,
      retryAfter: '1',
      body: { code: 'ABORT_PERSISTENCE_FAILED', generationProtocolVersion: 1 },
    });
    expect(
      toStopResponse({ ok: true, value: { streamId: 's1', persistenceFailed: true } }, at(2, false))
        .body,
    ).toEqual({
      success: true,
      aborted: 's1',
      generationProtocolVersion: 2,
      persistenceFailed: true,
    });
  });

  it('maps each refusal to its status, code and retry hint', () => {
    expect(toStopResponse({ ok: false, error: { code: 'run_replaced' } }, at(2, false))).toEqual({
      status: 409,
      body: { code: 'RUN_REPLACED', generationProtocolVersion: 2 },
    });
    expect(
      toStopResponse({ ok: false, error: { code: 'stop_in_progress' } }, at(2, false)),
    ).toMatchObject({ status: 409, retryAfter: '1', body: { code: 'STOP_IN_PROGRESS' } });
    expect(
      toStopResponse({ ok: false, error: { code: 'run_still_active' } }, at(2, false)),
    ).toMatchObject({ status: 409, retryAfter: '1', body: { code: 'RUN_STILL_ACTIVE' } });
    expect(toStopResponse({ ok: false, error: { code: 'job_not_found' } }, at(2, false))).toEqual({
      status: 404,
      body: {
        success: false,
        error: 'Job not found',
        streamId: 's1',
        generationProtocolVersion: 2,
      },
    });
    expect(
      toStopResponse({ ok: false, error: { code: 'unauthorized' } }, at(2, false)).status,
    ).toBe(403);
  });

  it('reads a settled run as a success on protocol v1 and as settled on v2', () => {
    const settled = {
      ok: false,
      error: { code: 'already_settled', terminalStatus: 'complete' },
    } as const;
    expect(toStopResponse(settled, at(1, true))).toEqual({
      status: 200,
      body: { success: true, aborted: 's1', generationProtocolVersion: 1 },
    });
    expect(toStopResponse(settled, at(2, false))).toEqual({
      status: 200,
      body: {
        success: false,
        settled: true,
        code: 'RUN_ALREADY_SETTLED',
        streamId: 's1',
        generationProtocolVersion: 2,
        terminalStatus: 'complete',
      },
    });
  });
});

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const CREATED = 1_700_000_000_000;

function makeJob(overrides: Partial<GenerationJob> = {}): GenerationJob {
  return {
    streamId: 'convo-1',
    status: 'running',
    createdAt: CREATED,
    metadata: { userId: 'user-1', conversationId: 'convo-1' },
    ...overrides,
  } as GenerationJob;
}

function makeJobData(overrides: Partial<SerializableJobData> = {}): SerializableJobData {
  return {
    streamId: 'convo-1',
    userId: 'user-1',
    status: 'aborted',
    createdAt: CREATED,
    conversationId: 'convo-1',
    userMessage: { messageId: 'user-msg', parentMessageId: 'root', text: 'hello' },
    responseMessageId: 'response-msg',
    endpoint: 'agents',
    model: 'test-model',
    sender: 'Agent',
    createdEventEmitted: true,
    ...overrides,
  } as SerializableJobData;
}

function makeDeps(abort?: Partial<AbortResult>): {
  deps: StopGenerationDeps;
  calls: { saved: unknown[]; convos: unknown[] };
} {
  const calls = { saved: [] as unknown[], convos: [] as unknown[] };
  const jobData = abort && 'jobData' in abort ? abort.jobData : makeJobData();
  const deps = {
    jobs: {
      getJob: jest.fn(async () => undefined),
      abortJob: jest.fn(async (_streamId: string, options) => {
        const pending: AbortResult = {
          success: true,
          jobData: jobData ?? null,
          content: [{ type: 'text', text: 'partial answer' }] as AbortResult['content'],
          text: 'partial answer',
          finalEvent: {},
          collectedUsage: [],
          ...abort,
        };
        if (pending.success && options?.beforePublish) {
          try {
            await options.beforePublish(pending);
          } catch {
            return { ...pending, persistenceFailed: true };
          }
        }
        return pending;
      }),
    },
    messages: {
      getMessages: jest.fn(async () => [{ _id: 'anchor' }]),
      saveMessage: jest.fn(async (_ctx: unknown, message: { messageId: string }) => {
        calls.saved.push(message);
        return { ...message, _id: `${message.messageId}-id` };
      }),
      getPersistedPrivateTextId: jest.fn(async () => null),
      getPrivateMessageTexts: jest.fn(async () => []),
    },
    getConvo: jest.fn(async () => null),
    runs: { abort: jest.fn(async () => true) },
    settleEvent: jest.fn(async () => true),
    restoreEventProject: jest.fn(),
    saveConvo: jest.fn(async (_ctx: unknown, convo: unknown) => {
      calls.convos.push(convo);
      return convo;
    }),
    checkpoints: {
      capture: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
    },
    schedules: {
      bindFixedScheduleStop: jest.fn(async () => true),
      beginFixedScheduleStop: jest.fn(async () => 'attempt'),
      acknowledgeFixedScheduleStop: jest.fn(async () => true),
      beginScheduledStop: jest.fn(async () => true as const),
      acknowledgeScheduledStopPersistence: jest.fn(async () => undefined),
      recordScheduleOutcome: jest.fn(async () => true),
    },
  } as unknown as StopGenerationDeps;
  return { deps, calls };
}

const input = (overrides: Partial<StopGenerationInput> = {}): StopGenerationInput => ({
  streamId: 'convo-1',
  job: makeJob(),
  user: { id: 'user-1' },
  ...overrides,
});

describe('canStopGeneration', () => {
  it('allows the owner, and an untenanted job for its owner', () => {
    expect(canStopGeneration(makeJob(), { id: 'user-1' })).toBe(true);
    expect(canStopGeneration(makeJob(), { id: 'user-1', tenantId: 't1' })).toBe(true);
  });

  it('refuses another user and another tenant', () => {
    expect(canStopGeneration(makeJob(), { id: 'user-2' })).toBe(false);
    const tenanted = makeJob({ metadata: { userId: 'user-1', tenantId: 't1' } });
    expect(canStopGeneration(tenanted, { id: 'user-1', tenantId: 't2' })).toBe(false);
  });
});

describe('findNewChatRun', () => {
  const user = { id: 'user-1' };
  const chat = (id: string, overrides: Partial<GenerationJob> = {}) =>
    makeJob({ streamId: id, metadata: { userId: 'user-1', conversationId: id }, ...overrides });
  const api = makeJob({
    streamId: 'resp_1',
    metadata: { userId: 'user-1', conversationId: 'convo-9' },
  });
  const find = (list: GenerationJob[], generationCreatedAt?: number) =>
    findNewChatRun(
      { user, generationCreatedAt },
      {
        getActiveJobIdsForUser: async () => list.map(({ streamId }) => streamId),
        getJob: async (id) => list.find(({ streamId }) => streamId === id),
      },
    );

  it('finds the one chat that is running or waits for its person', async () => {
    for (const status of ['running', 'requires_action'] as const) {
      const job = chat('a', { status });
      expect(await find([job])).toEqual({ ok: true, value: { streamId: 'a', job } });
    }
    const early = makeJob({ streamId: 'a', metadata: { userId: 'user-1' } });
    expect(await find([early])).toMatchObject({ value: { streamId: 'a' } });
  });

  it('never means a run with a stream of its own, whether or not a chat runs too', async () => {
    expect(await find([api])).toEqual({ ok: true, value: null });
    expect(await find([api], CREATED)).toEqual({ ok: true, value: null });
    expect(await find([api, chat('a')])).toMatchObject({ value: { streamId: 'a' } });
  });

  it('tells several chats apart by their start, and refuses to guess', async () => {
    const chats = [chat('a'), chat('b', { createdAt: CREATED + 1 })];
    expect(await find(chats)).toEqual({ ok: false, error: { code: 'ambiguous' } });
    expect(await find(chats, CREATED + 1)).toMatchObject({ value: { streamId: 'b' } });
    expect(await find(chats, CREATED + 2)).toEqual({ ok: true, value: null });
  });

  it('leaves out what has ended and what belongs to somebody else', async () => {
    const others = [
      chat('a', { status: 'complete' }),
      chat('b', { metadata: { userId: 'user-2' } }),
      chat('c', { metadata: { userId: 'user-1', tenantId: 't2' } }),
    ];
    expect(await find(others)).toEqual({ ok: true, value: null });
  });
});

describe('stopGeneration', () => {
  describe('for a run that failed and nobody stopped', () => {
    const failure = { notice: 'notice', error: 'gone' };
    const transform = (deps: StopGenerationDeps, created: boolean, content: object[]) =>
      jest
        .mocked(deps.jobs.abortJob)
        .mock.calls[0][1]?.transformAbortContent?.(
          content as Parameters<
            NonNullable<
              NonNullable<Parameters<typeof deps.jobs.abortJob>[1]>['transformAbortContent']
            >
          >[0],
          makeJobData({ createdEventEmitted: created }),
        );

    it('closes the answer with the notice, and leaves nothing of a run that showed nothing', async () => {
      const { deps } = makeDeps();
      await stopGeneration(input({ failure }), deps);
      const text = { type: 'text', text: 'partial' };
      const error = { type: 'error', error: 'notice' };
      expect(deps.jobs.abortJob).toHaveBeenCalledWith(
        'convo-1',
        expect.objectContaining({ failed: true }),
      );
      expect(transform(deps, true, [text])).toEqual([text, error]);
      expect(transform(deps, true, [])).toEqual([error]);
      expect(transform(deps, false, [])).toEqual([]);
    });

    it('does not mark the reply as stopped by a person', async () => {
      const { deps, calls } = makeDeps();
      await stopGeneration(input({ failure }), deps);
      expect(jest.mocked(deps.jobs.abortJob).mock.calls[0][1]?.stopped).toBeUndefined();
      const reply = calls.saved.find(
        (message) => (message as { messageId: string }).messageId === 'response-msg',
      );
      expect(reply).toMatchObject({ unfinished: true });
      expect(reply).not.toHaveProperty('finish_reason');
    });

    it('records a scheduled run as failed', async () => {
      const { deps } = makeDeps();
      const metadata = {
        userId: 'user-1',
        conversationId: 'convo-1',
        scheduleId: 'schedule',
        scheduledFor: '2026-01-01T00:00:00.000Z',
      };
      await stopGeneration(input({ job: makeJob({ metadata }), failure }), deps);
      expect(deps.schedules.acknowledgeScheduledStopPersistence).toHaveBeenCalledWith(
        expect.objectContaining({
          settle: { status: 'error', error: 'gone', conversationId: 'convo-1' },
        }),
      );
    });
  });

  it("refuses another user's generation without touching the job", async () => {
    const { deps } = makeDeps();
    const result = await stopGeneration(input({ user: { id: 'intruder' } }), deps);
    expect(result).toEqual({ ok: false, error: { code: 'unauthorized' } });
    expect(deps.jobs.abortJob).not.toHaveBeenCalled();
  });

  it('stops an event run also when the mark that a person did cannot be written', async () => {
    const { deps } = makeDeps();
    const trigger = {
      subject: { kind: 'subscription', id: 'sub-1' },
      delivery: { key: 'd1', event: { id: 'e1', type: 'demo', occurredAt: CREATED } },
    };
    const job = makeJob({
      metadata: { userId: 'user-1', conversationId: 'convo-1', trigger },
    } as Partial<GenerationJob>);
    jest.mocked(deps.runs.abort).mockRejectedValueOnce(new Error('store down'));
    await expect(stopGeneration(input({ job }), deps)).resolves.toMatchObject({ ok: true });
    expect(deps.runs.abort).toHaveBeenCalledWith(trigger, 'stop');
  });

  it('ends the run of an event that waited for approval, which no turn is left to do', async () => {
    const trigger = {
      subject: { kind: 'subscription', id: 'sub-1' },
      delivery: { key: 'd1', event: { id: 'e1', type: 'demo', occurredAt: CREATED } },
    };
    const metadata = { userId: 'user-1', conversationId: 'convo-1', trigger };
    const stopAt = async (status: string) => {
      const { deps } = makeDeps();
      const job = makeJob({ status, metadata } as Partial<GenerationJob>);
      await expect(stopGeneration(input({ job }), deps)).resolves.toMatchObject({ ok: true });
      return jest.mocked(deps.settleEvent).mock.calls;
    };
    expect(await stopAt('running')).toEqual([]);
    const [[run]] = await stopAt('requires_action');
    expect(run).toMatchObject({ status: 'interrupted', jobCreatedAt: CREATED });
    expect(run.executionContext?.source).toMatchObject({ subject: trigger.subject });
  });

  it('refuses a replaced epoch before any side effect', async () => {
    const { deps } = makeDeps();
    const result = await stopGeneration(input({ generationCreatedAt: CREATED + 1 }), deps);
    expect(result).toEqual({ ok: false, error: { code: 'run_replaced' } });
    expect(deps.jobs.abortJob).not.toHaveBeenCalled();
    expect(deps.schedules.beginScheduledStop).not.toHaveBeenCalled();
  });

  it('aborts a running generation fenced to its epoch and saves the partial before the FINAL', async () => {
    const { deps, calls } = makeDeps();
    const result = await stopGeneration(input(), deps);

    expect(result).toEqual({ ok: true, value: { streamId: 'convo-1', persistenceFailed: false } });
    expect(deps.jobs.abortJob).toHaveBeenCalledWith(
      'convo-1',
      expect.objectContaining({ expectedCreatedAt: CREATED, stopped: true }),
    );
    const response = calls.saved.find(
      (message) => (message as { messageId: string }).messageId === 'response-msg',
    ) as Record<string, unknown>;
    expect(response).toMatchObject({
      parentMessageId: 'user-msg',
      conversationId: 'convo-1',
      text: 'partial answer',
      isCreatedByUser: false,
      unfinished: true,
      finish_reason: 'cancelled',
      error: false,
      user: 'user-1',
    });
    expect(calls.convos).toHaveLength(1);
  });

  it('saves an edited message stopped before text preparation without the old PDF notice', async () => {
    const file = { file_id: 'p', filename: 'report.pdf', llmDeliveryPath: 'text' };
    const body = {
      editOf: 'original',
      files: [{ ...file, pdfGaps: { missing: 1, total: 2, ranges: [[2, 2]] } }],
    };
    await admitChatTurn(
      { body },
      { text: 'edited', conversationId: 'convo-1', isNew: false },
      { claimSessionStart: jest.fn(), saveStartNotes: jest.fn(), addPluginNotes: jest.fn() },
    );
    const jobData = makeJobData({
      userMessage: {
        messageId: 'edited',
        parentMessageId: 'root',
        text: 'edited',
        files: body.files,
      },
    });
    const { deps, calls } = makeDeps({ jobData, text: '', content: [] });
    await stopGeneration(input(), deps);
    expect(calls.saved[0]).toMatchObject({ messageId: 'edited', files: [file] });
    expect(calls.saved[0]).not.toHaveProperty('files.0.pdfGaps');
  });

  it('records a Discord stop even before the first word', async () => {
    const jobData = makeJobData({
      trigger: { delivery: { event: { type: 'discord.ask', id: 'ask', occurredAt: CREATED } } },
    });
    const { deps, calls } = makeDeps({ jobData, text: '', content: [] });
    await stopGeneration(input(), deps);
    expect(calls.saved).toContainEqual(
      expect.objectContaining({
        messageId: 'response-msg',
        unfinished: true,
        metadata: expect.objectContaining({ stopped: true }),
      }),
    );
  });

  it('keeps a batched prefix out of model history when Stop owns persistence', async () => {
    const { deps, calls } = makeDeps({ jobData: makeJobData({ assistantBatch: true }) });
    setPiiRegexProgramSizer(getPiiRegexProgramSize);
    await stopGeneration(
      input({
        appConfig: {
          config: {
            outputProtection: {
              version: 1,
              assistantText: {
                timeoutMs: 5000,
                starterPatterns: [],
                customPatterns: [{ id: 'private', label: 'Private', regex: 'private phrase' }],
              },
            },
          },
        },
      }),
      deps,
    );
    expect(calls.saved).toContainEqual(
      expect.objectContaining({
        messageId: 'response-msg',
        text: 'partial answer',
        finish_reason: 'assistant_output_failed',
      }),
    );
  });

  it('does not save a protected reply if its policy is no longer available', async () => {
    const { deps, calls } = makeDeps({ jobData: makeJobData({ assistantProtected: true }) });
    const result = await stopGeneration(input(), deps);
    expect(result).toEqual({ ok: true, value: { streamId: 'convo-1', persistenceFailed: true } });
    expect(calls.saved).not.toContainEqual(expect.objectContaining({ messageId: 'response-msg' }));
  });

  it('reports a persistence failure without claiming a clean stop', async () => {
    const { deps } = makeDeps();
    (deps.messages.saveMessage as jest.Mock).mockRejectedValue(new Error('db down'));
    const result = await stopGeneration(input(), deps);
    expect(result).toEqual({ ok: true, value: { streamId: 'convo-1', persistenceFailed: true } });
  });

  it('answers job_not_found when the abort lost the job, and releases a scheduled stamp', async () => {
    const { deps } = makeDeps({ success: false, failureReason: 'job_not_found', jobData: null });
    const job = makeJob({
      metadata: { userId: 'user-1', scheduleId: 's1', scheduledFor: '2026-12-01T00:00:00Z' },
    });
    const result = await stopGeneration(input({ job }), deps);
    expect(result).toEqual({ ok: false, error: { code: 'job_not_found' } });
    expect(deps.schedules.acknowledgeScheduledStopPersistence).toHaveBeenCalledWith({
      scheduleId: 's1',
      scheduledFor: '2026-12-01T00:00:00Z',
    });
  });

  it('answers stop_in_progress while another stop owns a scheduled run', async () => {
    const { deps } = makeDeps();
    (deps.schedules.beginScheduledStop as jest.Mock).mockResolvedValue('in_progress');
    const job = makeJob({
      metadata: { userId: 'user-1', scheduleId: 's1', scheduledFor: '2026-12-01T00:00:00Z' },
    });
    const result = await stopGeneration(input({ job }), deps);
    expect(result).toEqual({ ok: false, error: { code: 'stop_in_progress' } });
    expect(deps.jobs.abortJob).not.toHaveBeenCalled();
  });

  it('reports a generation that settled on its own with its terminal status', async () => {
    const { deps } = makeDeps({ success: false, failureReason: 'already_settled' });
    (deps.jobs.getJob as jest.Mock).mockResolvedValue(makeJob({ status: 'complete' }));
    const result = await stopGeneration(input(), deps);
    expect(result).toEqual({
      ok: false,
      error: { code: 'already_settled', terminalStatus: 'complete' },
    });
  });

  it('settles a paused scheduled run as interrupted and prunes its checkpoint', async () => {
    const { deps } = makeDeps();
    const job = makeJob({
      status: 'requires_action',
      metadata: {
        userId: 'user-1',
        conversationId: 'convo-1',
        scheduleId: 's1',
        scheduledFor: '2026-12-01T00:00:00Z',
        checkpointNamespace: 'gen-1',
        pendingAction: { type: 'tool_approval' } as never,
      },
    });
    const result = await stopGeneration(input({ job }), deps);
    expect(result.ok).toBe(true);
    expect(deps.checkpoints.capture).not.toHaveBeenCalled();
    expect(deps.checkpoints.remove).toHaveBeenCalledWith(
      'convo-1',
      undefined,
      undefined,
      expect.objectContaining({ checkpointNamespace: 'gen-1', throwOnError: true }),
    );
    expect(deps.schedules.recordScheduleOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 's1', status: 'interrupted', streamId: 'convo-1' }),
    );
  });
});

describe('resolveNewChatAbortTarget', () => {
  it('derives the deterministic RFC 4122 v5 conversation id and validates clientRequestId', () => {
    const id = deriveNewConversationId('user-1', 'req-abc_1');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveNewConversationId('user-1', 'req-abc_1')).toBe(id);
    expect(deriveNewConversationId('user-1', 'req-abc_2')).not.toBe(id);
    expect(isValidClientRequestId('req-abc_1:2')).toBe(true);
    expect(isValidClientRequestId('')).toBe(false);
    expect(isValidClientRequestId('has spaces')).toBe(false);
  });

  it('resolves live job, pre-create fence, settled race, and coordinate mismatch cleanly', async () => {
    const user = { id: 'user-1' };
    const clientRequestId = 'req-1';
    const derivedId = deriveNewConversationId(user.id, clientRequestId);
    const liveJob = makeJob({
      streamId: derivedId,
      metadata: {
        userId: user.id,
        conversationId: derivedId,
        idempotencyClientRequestId: clientRequestId,
      },
    });

    const resolve = (jobs: Parameters<typeof resolveNewChatAbortTarget>[1]) =>
      resolveNewChatAbortTarget({ user, clientRequestId, protocol: 2, legacy: false }, jobs);

    await expect(
      resolve({ getJob: async () => liveJob, fenceGenerationClaimForRecovery: jest.fn() }),
    ).resolves.toEqual({ kind: 'job', streamId: derivedId, job: liveJob });

    await expect(
      resolve({
        getJob: async () => undefined,
        fenceGenerationClaimForRecovery: async () => 'fenced',
      }),
    ).resolves.toEqual({
      kind: 'response',
      response: {
        status: 200,
        body: { success: true, fenced: true, generationProtocolVersion: 2 },
      },
    });

    await expect(
      resolve({
        getJob: async () => undefined,
        fenceGenerationClaimForRecovery: async () => 'started',
      }),
    ).resolves.toMatchObject({
      kind: 'response',
      response: { status: 200, body: { settled: true, streamId: derivedId } },
    });

    await expect(
      resolve({
        getJob: async () => undefined,
        fenceGenerationClaimForRecovery: async () => {
          throw new Error('Mismatched generation idempotency claim coordinates');
        },
      }),
    ).resolves.toMatchObject({
      kind: 'response',
      response: { status: 404, body: { streamId: derivedId } },
    });
  });
});
