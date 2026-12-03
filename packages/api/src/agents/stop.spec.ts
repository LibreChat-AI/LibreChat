import type { Subscription } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AbortResult, SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { StopGenerationDeps, StopGenerationInput } from './stop';
import type { GenerationJob } from '~/types/stream';
import { canStopGeneration, stopGeneration, toStopResponse } from './stop';
import { restoreEventProject } from './events/project';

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

describe('stopGeneration', () => {
  it("refuses another user's generation without touching the job", async () => {
    const { deps } = makeDeps();
    const result = await stopGeneration(input({ user: { id: 'intruder' } }), deps);
    expect(result).toEqual({ ok: false, error: { code: 'unauthorized' } });
    expect(deps.jobs.abortJob).not.toHaveBeenCalled();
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
      expect.objectContaining({ expectedCreatedAt: CREATED }),
    );
    const response = calls.saved.find(
      (message) => (message as { messageId: string }).messageId === 'response-msg',
    ) as Record<string, unknown>;
    expect(response).toMatchObject({
      parentMessageId: 'user-msg',
      conversationId: 'convo-1',
      text: 'partial answer',
      isCreatedByUser: false,
      error: false,
      user: 'user-1',
    });
    expect(calls.convos).toHaveLength(1);
  });

  describe('a subscription delivery whose original save has not finished', () => {
    const projectId = '0123456789abcdef01234567';
    const finalAt = '2026-12-03T18:00:00.000Z';

    function eventStop(destination: string | null = projectId, mode?: 'legacy' | 'existing') {
      const jobData = makeJobData({
        agent_id: 'agent',
        trigger: { subject: { kind: 'subscription', id: 'sub' } },
        ...(mode == null && {
          eventProject: { id: destination, conversationId: 'convo-1', revision: 7 },
        }),
        mcpRequestBody: {
          conversationId: 'convo-1',
          messageId: 'response-msg',
          codeEnvironmentMode: 'without_attached',
        },
      });
      const finalEvent = {};
      const { deps, calls } = makeDeps({ jobData, finalEvent });
      const subscription = {
        enabled: true,
        user: 'user-1',
        agentId: 'agent',
        revision: 7,
        chatProjectId: destination,
      } as Subscription;
      const verification = {
        getSubscription: jest.fn(async () => subscription),
        loadOwner: jest.fn(
          async (): Promise<IUser | null> => ({ id: 'user-1', role: 'ADMIN' }) as IUser,
        ),
        getRoleByName: jest.fn(async (role: string) => (role === 'ADMIN' ? {} : null)),
      };
      const restore = jest.mocked(deps.restoreEventProject);
      restore.mockImplementation((job) => restoreEventProject(job, verification));
      // The request's original write cannot win: only Stop can insert in this harness.
      let projectExists = true;
      let stored: Record<string, unknown> | null =
        mode === 'existing'
          ? {
              conversationId: 'convo-1',
              chatProjectId: 'moved-project',
              codeEnvironmentMode: 'attached',
            }
          : null;
      jest
        .mocked(deps.getConvo)
        .mockImplementation(async () => stored as Awaited<ReturnType<typeof deps.getConvo>>);
      jest.mocked(deps.saveConvo).mockImplementation(async (ctx, fields, options) => {
        if (stored == null) {
          if (options?.noUpsert) return null;
          const binding = ctx.initialProject;
          if (binding && (!(await binding.verify()) || (binding.id != null && !projectExists))) {
            throw new Error('First write refused');
          }
          stored = { ...fields, chatProjectId: binding?.id ?? undefined };
        }
        return {
          ...stored,
          ...(options?.stampReply && {
            lastResponseAt: finalAt,
            lastResponseMessageId: options.replyMessageId,
          }),
        } as Awaited<ReturnType<typeof deps.saveConvo>>;
      });
      return {
        deps,
        calls,
        finalEvent,
        subscription,
        verification,
        dropProject: () => {
          projectExists = false;
        },
        stored: () => stored,
      };
    }

    it.each([projectId, null])(
      'files and announces a partial reply with destination %p',
      async (destination) => {
        const env = eventStop(destination);
        const result = await stopGeneration(input(), env.deps);

        expect(result).toMatchObject({ ok: true, value: { persistenceFailed: false } });
        expect(env.stored()).toMatchObject({
          chatProjectId: destination ?? undefined,
          codeEnvironmentMode: 'without_attached',
        });
        expect(env.deps.saveConvo).toHaveBeenNthCalledWith(
          2,
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            noUpsert: true,
            appendMessageIds: ['user-msg-id', 'response-msg-id'],
            replyMessageId: 'response-msg',
          }),
        );
        expect(env.finalEvent).toMatchObject({
          conversation: {
            conversationId: 'convo-1',
            lastResponseAt: finalAt,
            lastResponseMessageId: 'response-msg',
          },
        });
      },
    );

    it.each([
      'deleted project',
      'revoked access',
      'changed revision',
      'changed tenant',
      'missing owner',
      'legacy job',
    ])('reconciles without writing a loose chat or orphan messages for %s', async (reason) => {
      const env = eventStop(projectId, reason === 'legacy job' ? 'legacy' : undefined);
      if (reason === 'deleted project') env.dropProject();
      if (reason === 'revoked access')
        env.verification.loadOwner.mockResolvedValue({ id: 'user-1', role: 'USER' } as IUser);
      if (reason === 'changed revision') env.subscription.revision++;
      if (reason === 'changed tenant')
        env.verification.loadOwner.mockResolvedValue({
          id: 'user-1',
          role: 'ADMIN',
          tenantId: 'other',
        } as IUser);
      if (reason === 'missing owner') env.verification.loadOwner.mockResolvedValue(null);
      const result = await stopGeneration(input(), env.deps);

      expect(result).toMatchObject({ ok: true, value: { persistenceFailed: true } });
      expect(env.stored()).toBeNull();
      expect(env.calls.saved).toEqual([]);
      expect(env.finalEvent).toEqual({});
    });

    it('keeps placement and env on an existing chat even without an insert binding', async () => {
      const env = eventStop(null, 'existing');
      const result = await stopGeneration(input(), env.deps);

      expect(result).toMatchObject({ ok: true, value: { persistenceFailed: false } });
      expect(env.deps.restoreEventProject).not.toHaveBeenCalled();
      expect(env.deps.saveConvo).toHaveBeenCalledTimes(1);
      expect(env.deps.saveConvo).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ noUpsert: true }),
      );
      expect(env.stored()).toMatchObject({
        chatProjectId: 'moved-project',
        codeEnvironmentMode: 'attached',
      });
    });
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
