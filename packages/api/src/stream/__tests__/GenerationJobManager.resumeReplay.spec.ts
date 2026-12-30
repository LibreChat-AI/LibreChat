import { StepEvents } from 'librechat-data-provider';
import { getProtectedTelemetryScope, withProtectedTelemetryScope } from '@librechat/data-schemas';
import type { StandardGraph } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { ServerSentEvent } from '~/types';
import {
  getSourceKey,
  getScheduleSource,
  restoreExecutionContext,
} from '~/agents/authority/context';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createToolTimingTracker } from '~/agents/toolTiming';

jest.spyOn(console, 'log').mockImplementation();

function createInMemoryManager(): GenerationJobManagerClass {
  return createManagerWithStore(new InMemoryJobStore({ ttlAfterComplete: 60000 }));
}

function createManagerWithStore(store: InMemoryJobStore): GenerationJobManagerClass {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: store,
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  return manager;
}

class SnapshotReplayJobStore extends InMemoryJobStore {
  async getJob(streamId: string) {
    const job = await super.getJob(streamId);
    return job ? { ...job } : null;
  }

  async updateJob(streamId: string, updates: Parameters<InMemoryJobStore['updateJob']>[1]) {
    if (updates.replayEvents) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await super.updateJob(streamId, updates);
  }
}

class PartialRunStepJobStore extends InMemoryJobStore {
  private persistedRunSteps: Agents.RunStep[] = [];

  setPersistedRunSteps(runSteps: Agents.RunStep[]): void {
    this.persistedRunSteps = runSteps;
  }

  async getRunSteps(): Promise<Agents.RunStep[]> {
    return this.persistedRunSteps;
  }
}

function createSnapshotReplayManager(): GenerationJobManagerClass {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new SnapshotReplayJobStore({ ttlAfterComplete: 60000 }),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  return manager;
}

describe('GenerationJobManager resume replay events', () => {
  let manager: GenerationJobManagerClass | undefined;

  afterEach(async () => {
    await manager?.destroy();
    manager = undefined;
  });

  test.each(['done', 'error'] as const)(
    'retains replay protection during live %s detachment outside the request',
    async (terminal) => {
      const store = new InMemoryJobStore();
      const transport = new InMemoryEventTransport();
      manager = new GenerationJobManagerClass();
      manager.configure({ jobStore: store, eventTransport: transport, isRedis: false });
      manager.initialize();
      const streamId = 'protected-replay';
      const job = await manager.createJob(streamId, 'owner', streamId);
      const detach = store.detachSubscriber.bind(store);
      let observed: ReturnType<typeof getProtectedTelemetryScope>;
      let finish!: () => void;
      const detached = new Promise<void>((resolve) => {
        finish = resolve;
      });
      jest.spyOn(store, 'detachSubscriber').mockImplementation(async (...args) => {
        observed = getProtectedTelemetryScope();
        await detach(...args);
        finish();
      });
      const scope = { tenantId: 'protected-tenant' };
      const replay = await withProtectedTelemetryScope(scope, () =>
        manager!.subscribeWithResume(streamId, jest.fn(), jest.fn(), jest.fn(), {
          expectedCreatedAt: job.createdAt,
        }),
      );
      expect(replay.subscription).not.toBeNull();
      replay.subscription?.activate();
      expect(getProtectedTelemetryScope()).toBeUndefined();
      if (terminal === 'done') transport.emitDone(streamId, { final: true }, job.createdAt);
      else transport.emitError(streamId, 'synthetic failure', job.createdAt);
      await detached;
      expect(observed).toBe(scope);
      expect(getProtectedTelemetryScope()).toBeUndefined();
    },
  );

  test('retires a disconnected compaction during shutdown @scenario:shutdown', async () => {
    const retireCompaction = jest.fn();
    manager = new GenerationJobManagerClass();
    manager.setCompactionRetirement(retireCompaction);
    manager.initialize();
    const job = await manager.createJob('stream', 'user', 'conversation', {
      initialMetadata: { compact: true },
    });
    await manager.destroy();
    manager = undefined;
    expect(retireCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ streamId: 'stream', createdAt: job.createdAt }),
    );
  });

  test('preserves a compaction anchor after the created event @scenario:resume-anchor', async () => {
    manager = createInMemoryManager();
    const streamId = 'compact-resume';
    await manager.createJob(streamId, 'user', streamId, { initialMetadata: { compact: true } });
    await manager.emitChunk(streamId, {
      created: true,
      message: { messageId: 'leaf', parentMessageId: 'parent', conversationId: streamId, text: '' },
    } as ServerSentEvent);
    expect((await manager.getResumeState(streamId))?.userMessage).toEqual({
      messageId: 'leaf',
      conversationId: streamId,
      text: '',
    });
  });

  test('keeps the selected image area of a turn after the created event', async () => {
    manager = createInMemoryManager();
    const imageEdit = {
      file_id: 'file-1',
      shapes: [{ type: 'rect' as const, x: 0, y: 0, width: 0.5, height: 0.5 }],
    };
    await manager.createJob('area', 'user-1', 'area');
    await manager.emitChunk('area', {
      created: true,
      streamId: 'area',
      message: {
        messageId: 'leaf',
        conversationId: 'area',
        text: 'edit',
        isCreatedByUser: true,
        imageEdit,
      },
    } as ServerSentEvent);

    expect((await manager.getJob('area'))?.metadata.userMessage?.imageEdit).toEqual(imageEdit);
  });

  test('projects regeneration ownership into resume state', async () => {
    manager = createInMemoryManager();
    const streamId = `regenerate-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId, {
      initialMetadata: {
        responseMessageId: 'edited-response',
        isRegenerate: true,
      },
    });

    await expect(manager.getResumeState(streamId)).resolves.toMatchObject({
      responseMessageId: 'edited-response',
      isRegenerate: true,
    });
  });

  test('replays bounded first-fragment and dispatch evidence without tool arguments', async () => {
    manager = createInMemoryManager();
    const streamId = `tool-timing-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);
    const first = {
      event: StepEvents.ON_TOOL_PREPARATION,
      data: {
        id: 'step-1',
        index: 0,
        observed_at: 100,
      },
    };
    const named = {
      event: StepEvents.ON_TOOL_PREPARATION,
      data: {
        id: 'step-1',
        index: 0,
        toolCallId: 'call-1',
        observed_at: 200,
      },
    };
    const dispatched = {
      event: StepEvents.ON_TOOL_CALLS_DISPATCHED,
      data: {
        dispatched_at: 500,
        toolCalls: [{ id: 'call-1', name: 'query', stepId: 'step-1' }],
      },
    };
    for (const event of [first, named, dispatched, named]) await manager.emitChunk(streamId, event);
    const state = await manager.getResumeState(streamId);
    expect(state?.replayEvents).toEqual([first, named, dispatched]);
    expect(JSON.stringify(state?.replayEvents)).not.toContain('args');
    const rebuilt = createToolTimingTracker(state?.replayEvents ?? []);
    rebuilt.completed('step-1', 'call-1', 560);
    expect(rebuilt.take('call-1', 'step-1')).toEqual({
      toolPreparationDurationMs: 400,
      toolExecutionDurationMs: 60,
    });
  });

  test('includes OAuth run step and delta replay events in resume state', async () => {
    manager = createInMemoryManager();
    const streamId = `oauth-delta-resume-${Date.now()}`;
    const expiresAt = Date.now() + 60_000;
    await manager.createJob(streamId, 'user-1', streamId);

    const runStepEvent = {
      event: 'on_run_step',
      data: {
        id: 'step-oauth',
        runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
        },
      },
    } satisfies ServerSentEvent;
    const authEvent = {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: expiresAt,
        },
      },
    } satisfies ServerSentEvent;

    await manager.emitChunk(streamId, runStepEvent);
    await manager.emitChunk(streamId, authEvent);
    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: {
        id: 'step-regular',
        runId: 'response-1',
        index: 1,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-regular', name: 'regular-tool', args: '{}' }],
        },
      },
    });
    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-no-auth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'regular-tool', args: '{}' }],
        },
      },
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toEqual([runStepEvent, authEvent]);
    expect(resumeState?.pendingOAuthPrompts).toEqual([
      {
        stepId: 'step-oauth',
        runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
        index: 0,
        toolCallId: 'call-oauth',
        toolName: 'oauth_mcp_Google-Workspace',
        authURL: 'https://auth.example.com/oauth',
        expiresAt,
      },
    ]);

    await manager.emitChunk(streamId, {
      event: 'on_run_step_completed',
      data: {
        result: {
          id: 'step-oauth',
          index: 0,
          tool_call: {
            id: 'call-oauth',
            name: 'oauth_mcp_Google-Workspace',
            output: 'OAuth authentication completed',
          },
        },
      },
    });

    await expect(manager.getResumeState(streamId)).resolves.toMatchObject({
      pendingOAuthPrompts: undefined,
    });
  });

  test('returns the open sign-in prompts of actions, and none as an event to replay', async () => {
    manager = createInMemoryManager();
    const streamId = 'action-prompt-resume';
    const name = 'readStock_action_shop';
    const expiresAt = Date.now() + 60_000;
    await manager.createJob(streamId, 'user-1', streamId);
    const prompt = (id: string, auth: string): ServerSentEvent => ({
      event: 'on_run_step_delta',
      data: {
        id: `step-${id}`,
        delta: {
          type: 'tool_calls',
          tool_calls: [{ id, turn: 0, args: '' }],
          auth,
          ...(auth && { expires_at: expiresAt }),
        },
      },
    });
    for (const [index, id] of ['a', 'b'].entries()) {
      await manager.emitChunk(streamId, {
        event: 'on_run_step',
        data: {
          id: `step-${id}`,
          runId: 'response',
          index,
          stepDetails: { type: 'tool_calls', tool_calls: [{ id, name, args: '{}' }] },
        },
      });
      await manager.emitChunk(streamId, prompt(id, `https://shop.example.com/${id}`));
    }
    const open = (id: string, index: number) => ({
      stepId: `step-${id}`,
      runId: 'response',
      index,
      toolCallId: id,
      toolName: name,
      authURL: `https://shop.example.com/${id}`,
      expiresAt,
    });

    const both = await manager.getResumeState(streamId);
    expect(both?.pendingOAuthPrompts).toEqual([open('a', 0), open('b', 1)]);
    expect(both?.replayEvents).toEqual([]);

    await manager.emitChunk(streamId, prompt('a', ''));
    const one = await manager.getResumeState(streamId);
    expect(one?.pendingOAuthPrompts).toEqual([open('b', 1)]);
    expect(one?.replayEvents).toEqual([]);

    /** A sign-in that failed sends no end of its own: the call's result ends its prompt. */
    await manager.emitChunk(streamId, {
      event: 'on_run_step_completed',
      data: {
        result: {
          id: 'step-b',
          index: 1,
          type: 'tool_call',
          tool_call: { id: 'b', name, args: '{}', output: 'Authentication failed', progress: 1 },
        },
      },
    });
    expect((await manager.getResumeState(streamId))?.pendingOAuthPrompts).toBeUndefined();
  });

  test('retains emitted run steps when the live graph is unavailable during resume', async () => {
    manager = createInMemoryManager();
    const streamId = `run-step-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    const runStep = {
      id: 'step-approval',
      runId: 'response-1',
      index: 1,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-approval', name: 'approval_probe', args: '{}' }],
      },
    };

    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: runStep,
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.runSteps).toEqual([runStep]);
  });

  test('applies retained ask answers to reconnect snapshots', async () => {
    const store = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager = createManagerWithStore(store);
    const streamId = `ask-answer-resume-${Date.now()}`;
    const job = await manager.createJob(streamId, 'user-1', streamId);
    manager.setContentParts(streamId, [
      {
        type: 'tool_call',
        tool_call: { id: 'ask-1', name: 'ask_user_question', args: '' },
      },
    ]);
    await store.updateJob(
      streamId,
      {
        resolvedAskUserQuestions: [
          { request: { question: 'Which env?' }, output: 'staging', toolCallId: 'ask-1' },
        ],
      },
      job.createdAt,
    );

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.aggregatedContent).toEqual([
      {
        type: 'tool_call',
        tool_call: {
          id: 'ask-1',
          name: 'ask_user_question',
          args: JSON.stringify({ question: 'Which env?' }),
          output: 'staging',
          progress: 1,
        },
      },
    ]);
  });

  test('does not return a stale pending action with a newly resolved answer', async () => {
    const store = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager = createManagerWithStore(store);
    const streamId = `ask-answer-lifecycle-resume-${Date.now()}`;
    const job = await manager.createJob(streamId, 'user-1', streamId);
    manager.setContentParts(streamId, [
      {
        type: 'tool_call',
        tool_call: { id: 'ask-1', name: 'ask_user_question', args: '' },
      },
    ]);
    await store.updateJob(
      streamId,
      {
        status: 'running',
        resolvedAskUserQuestions: [
          { request: { question: 'Which env?' }, output: 'staging', toolCallId: 'ask-1' },
        ],
      },
      job.createdAt,
    );
    const getJob = store.getJob.bind(store);
    jest.spyOn(store, 'getJob').mockImplementationOnce(async (...args) => {
      const current = await getJob(...args);
      if (current == null) {
        return null;
      }
      return {
        ...current,
        status: 'requires_action',
        pendingAction: {
          actionId: 'stale-action',
          streamId,
          createdAt: Date.now(),
          payload: { type: 'ask_user_question', question: { question: 'Which env?' } },
        },
      };
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.aggregatedContent?.[0]).toMatchObject({
      tool_call: { output: 'staging' },
    });
    expect(resumeState?.pendingAction).toBeUndefined();
  });

  test('realigns a stale run-step index to the aggregated tool card by tool-call id', async () => {
    manager = createInMemoryManager();
    const streamId = `run-step-index-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);
    manager.setContentParts(streamId, [
      { type: 'text', text: 'Prepended content' },
      {
        type: 'tool_call',
        tool_call: {
          id: 'call-shifted',
          name: 'approval_probe',
          args: '{"value":"shifted"}',
        },
      },
    ]);

    const staleRunStep = {
      id: 'step-shifted',
      runId: 'response-1',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-shifted', name: 'approval_probe', args: '{}' }],
      },
    };
    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: staleRunStep,
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(staleRunStep.index).toBe(0);
    expect(resumeState?.runSteps).toEqual([{ ...staleRunStep, index: 1 }]);
  });

  test('realigns the persisted OAuth start replay with its normalized run-step index', async () => {
    manager = createInMemoryManager();
    const streamId = `oauth-index-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);
    manager.setContentParts(streamId, [
      { type: 'text', text: 'Prepended content' },
      {
        type: 'tool_call',
        tool_call: {
          id: 'call-oauth-shifted',
          name: 'oauth_mcp_Google-Workspace',
          args: '',
        },
      },
    ]);
    const staleReplayEvent = {
      event: 'on_run_step',
      data: {
        id: 'step-oauth-shifted',
        runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [
            {
              id: 'call-oauth-shifted',
              name: 'oauth_mcp_Google-Workspace',
              args: '',
            },
          ],
        },
      },
    } satisfies ServerSentEvent;

    await manager.emitChunk(streamId, staleReplayEvent);
    const resumeState = await manager.getResumeState(streamId);

    expect(staleReplayEvent.data.index).toBe(0);
    expect(resumeState?.runSteps[0]?.index).toBe(1);
    expect(resumeState?.replayEvents).toEqual([
      {
        ...staleReplayEvent,
        data: { ...staleReplayEvent.data, index: 1 },
      },
    ]);
  });

  test('merges persisted and buffered run steps, preferring the buffered version by id', async () => {
    const store = new PartialRunStepJobStore({ ttlAfterComplete: 60000 });
    manager = createManagerWithStore(store);
    const streamId = `run-step-merge-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    const persistedStep = {
      id: 'step-persisted',
      runId: 'response-1',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-persisted', name: 'approval_probe', args: '{}' }],
      },
    } as Agents.RunStep;
    const updatedPersistedStep = { ...persistedStep, index: 3 };
    const bufferedOnlyStep = {
      ...persistedStep,
      id: 'step-buffered',
      index: 4,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-buffered', name: 'approval_probe', args: '{}' }],
      },
    } as Agents.RunStep;
    store.setPersistedRunSteps([persistedStep]);

    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: updatedPersistedStep,
    });
    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: bufferedOnlyStep,
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.runSteps).toEqual([updatedPersistedStep, bufferedOnlyStep]);
  });

  test('orphan cleanup preserves steps buffered by a replacement during the lookup', async () => {
    const store = new PartialRunStepJobStore();
    const owner = createManagerWithStore(store);
    manager = owner;
    const streamId = 'cleanup-replacement';
    const job = await owner.createJob(streamId, 'user');
    const step = {
      id: 'new',
      runId: 'response',
      index: 0,
      stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'call', name: 'probe', args: '{}' }] },
    };
    await owner.emitChunk(streamId, { event: 'on_run_step', data: { ...step, id: 'old' } });

    // The runtime pass sees the job, then the buffer pass observes its removal.
    const exists = store.hasJob.bind(store);
    jest
      .spyOn(store, 'hasJob')
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        await store.deleteJob(streamId, job.createdAt);
        const present = await exists(streamId);
        await owner.createJob(streamId, 'user');
        await owner.emitChunk(streamId, { event: 'on_run_step', data: step });
        return present;
      });

    await owner['cleanup']();
    expect((await owner.getResumeState(streamId))?.runSteps).toEqual([step]);
  });

  test('does not carry live content or run steps into a replacement job with the same stream id', async () => {
    const store = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager = createManagerWithStore(store);
    const streamId = `run-step-replacement-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);
    const oldRunStep = {
      id: 'step-old-job',
      runId: 'response-old',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-old-job', name: 'approval_probe', args: '{}' }],
      },
    } as Agents.RunStep;
    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: oldRunStep,
    });
    store.setGraph(streamId, {
      contentData: [oldRunStep],
    } as unknown as StandardGraph);
    store.setContentParts(streamId, [{ type: 'text', text: 'old content' }]);
    store.setCollectedUsage(streamId, [{ input_tokens: 1, output_tokens: 2 }]);

    await manager.createJob(streamId, 'user-1', streamId);

    const resumeState = await manager.getResumeState(streamId);
    expect(resumeState?.runSteps).toEqual([]);
    expect(resumeState?.aggregatedContent).toEqual([]);
    expect(store.getCollectedUsage(streamId)).toEqual([]);
  });

  test('returns null when the generation is replaced during the resume snapshot', async () => {
    const store = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager = createManagerWithStore(store);
    const streamId = `resume-snapshot-replacement-${Date.now()}`;
    const predecessor = await manager.createJob(streamId, 'user-1', streamId);
    let releasePeek: (() => void) | undefined;
    const peekGate = new Promise<void>((resolve) => {
      releasePeek = resolve;
    });
    let signalPeekStarted: (() => void) | undefined;
    const peekStarted = new Promise<void>((resolve) => {
      signalPeekStarted = resolve;
    });
    const originalPeek = store.peekSteers.bind(store);
    jest.spyOn(store, 'peekSteers').mockImplementationOnce(async (...args) => {
      signalPeekStarted?.();
      await peekGate;
      return originalPeek(...args);
    });

    const reading = manager.getResumeState(streamId, predecessor.createdAt);
    await peekStarted;
    const replacement = await manager.createJob(streamId, 'user-1', streamId);
    releasePeek?.();

    await expect(reading).resolves.toBeNull();
    await expect(manager.getJob(streamId)).resolves.toMatchObject({
      createdAt: replacement.createdAt,
    });
  });

  test('rejects a delayed predecessor run step after the stream id is replaced', async () => {
    manager = createInMemoryManager();
    const streamId = `run-step-delayed-predecessor-${Date.now()}`;
    const predecessor = await manager.createJob(streamId, 'user-1', streamId);
    const replacement = await manager.createJob(streamId, 'user-1', streamId);
    const predecessorRunStep = {
      id: 'step-predecessor',
      runId: 'response-predecessor',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-predecessor', name: 'approval_probe', args: '{}' }],
      },
    };
    const replacementRunStep = {
      id: 'step-replacement',
      runId: 'response-replacement',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-replacement', name: 'approval_probe', args: '{}' }],
      },
    };

    await manager.emitChunk(
      streamId,
      { event: 'on_run_step', data: predecessorRunStep },
      { expectedCreatedAt: predecessor.createdAt },
    );
    await manager.emitChunk(
      streamId,
      { event: 'on_run_step', data: replacementRunStep },
      { expectedCreatedAt: replacement.createdAt },
    );

    const resumeState = await manager.getResumeState(streamId);
    expect(resumeState?.runSteps).toEqual([replacementRunStep]);
  });

  test('replaces OAuth replay event for the same step id', async () => {
    manager = createInMemoryManager();
    const streamId = `oauth-delta-replace-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/first',
          expires_at: 1780791946,
        },
      },
    });

    const replacementEvent = {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/latest',
          expires_at: 1780792000,
        },
      },
    } satisfies ServerSentEvent;

    await manager.emitChunk(streamId, replacementEvent);

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toEqual([replacementEvent]);
  });

  test('does not replay non-MCP action auth deltas', async () => {
    manager = createInMemoryManager();
    const streamId = `action-auth-delta-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-action-auth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'google_calendar_action_api_example_com', args: '' }],
          auth: 'https://auth.example.com/action',
          expires_at: 1780791946,
        },
      },
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toBeUndefined();
  });

  test('serializes replay event updates for concurrent MCP OAuth prompts', async () => {
    manager = createSnapshotReplayManager();
    const streamId = `oauth-delta-concurrent-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    const createRunStepEvent = (serverName: string, index: number) =>
      ({
        event: 'on_run_step',
        data: {
          id: `step-oauth-${serverName}`,
          runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
          index,
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: `call-${serverName}`, name: `oauth_mcp_${serverName}`, args: '' }],
          },
        },
      }) satisfies ServerSentEvent;

    const createAuthEvent = (serverName: string) =>
      ({
        event: 'on_run_step_delta',
        data: {
          id: `step-oauth-${serverName}`,
          delta: {
            type: 'tool_calls',
            tool_calls: [{ name: `oauth_mcp_${serverName}`, args: '' }],
            auth: `https://auth.example.com/${serverName}`,
            expires_at: 1780791946,
          },
        },
      }) satisfies ServerSentEvent;

    const events = [
      createRunStepEvent('Google-Workspace', 0),
      createAuthEvent('Google-Workspace'),
      createRunStepEvent('clickhouse-docs', 1),
      createAuthEvent('clickhouse-docs'),
    ];

    await Promise.all(events.map((event) => manager!.emitChunk(streamId, event)));

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toHaveLength(events.length);
    expect(resumeState?.replayEvents).toEqual(expect.arrayContaining(events));
  });
});

it('projects private completion authority for a freshly reconstructed approval job', async () => {
  const store = new InMemoryJobStore();
  const manager = createManagerWithStore(store);
  const identity = {
    scheduleId: 'schedule',
    ownerId: 'owner',
    tenantId: 'tenant',
    agentId: 'original-root',
    invocationMode: 'delegated' as const,
  };
  try {
    const job = await manager.createJob('completion', 'owner', 'completion', {
      initialMetadata: { scheduleMCPCompletion: identity },
    });
    const rebuilt = await manager.getJob('completion');
    expect(rebuilt?.metadata.scheduleMCPCompletion).toEqual(identity);
    expect(rebuilt?.metadata.scheduleId).toBeUndefined();
    expect(rebuilt?.createdAt).toBe(job.createdAt);
  } finally {
    await manager.destroy();
  }
});

it('projects the trigger that started a run for a freshly reconstructed approval job', async () => {
  const store = new InMemoryJobStore();
  const manager = createManagerWithStore(store);
  const trigger = {
    subject: { kind: 'key' as const, id: 'key-1' },
    delivery: {
      key: 'trigger_abc',
      event: { id: 'event-1', type: 'review.submitted', occurredAt: 1_000 },
    },
  };
  try {
    await manager.createJob('triggered', 'owner', 'triggered', {
      initialMetadata: { agent_id: 'root-agent', trigger },
    });
    await manager.createJob('untriggered', 'owner', 'untriggered', {
      initialMetadata: { agent_id: 'root-agent', scheduleId: 'schedule', scheduleManual: true },
    });
    const rebuilt = await manager.getJob('triggered');
    expect(rebuilt?.metadata.trigger).toEqual(trigger);
    expect(
      getSourceKey(restoreExecutionContext({ user: { id: 'owner' } }, rebuilt?.metadata)),
    ).toBe('key-1');
    // A job saved with schedule fields alone restores as a scheduled run, as it always has.
    const legacy = await manager.getJob('untriggered');
    expect(legacy?.metadata).not.toHaveProperty('trigger', expect.anything());
    expect(
      getScheduleSource(restoreExecutionContext({ user: { id: 'owner' } }, legacy?.metadata)),
    ).toEqual({ id: 'schedule', manual: true, resumed: true });
    // The patch path carries it the same way.
    await manager.updateMetadata('untriggered', { trigger: { delivery: trigger.delivery } });
    expect((await manager.getJob('untriggered'))?.metadata.trigger).toEqual({
      delivery: trigger.delivery,
    });
  } finally {
    await manager.destroy();
  }
});
