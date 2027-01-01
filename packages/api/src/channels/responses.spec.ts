import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import {
  PermissionBits,
  PrincipalType,
  PrincipalModel,
  ResourceType,
  ContentTypes,
  channelPreviewConfigSchema,
} from 'librechat-data-provider';
import type {
  ChannelRunRecord,
  ResponseStorage,
  StoredResponseRecord,
  ResponseHandoff,
  AgentMethods,
} from '@librechat/data-schemas';
import type { Response } from '~/agents/responses/types';
import type { ChannelGenerationJob } from './responses';
import {
  createResponseCompletion,
  createResponseExecutionConfirmation,
  createResponseExecutionRelease,
} from '~/agents/responses/completion';
import {
  incompleteResponse,
  stoppedOutput,
  stoppedResponse,
  failedResponse,
} from '~/agents/responses/segments';
import {
  buildPendingBackgroundResponse,
  createBackgroundResponseService,
} from '~/agents/responses/background';
import { createChannelResponseProjection, createChannelResponseRetirement } from './responses';
import { createHandoffTitles, handoffOutcomes } from '~/agents/remote/handoffs';
import { createResponseRetirement } from '~/agents/responses/retirement';
import { answerTasks } from '~/agents/remote/preview';
import { GenerationJobManager } from '~/stream';

let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
let stored: StoredResponseRecord;
let run: ChannelRunRecord;
const owner = { userId: '000000000000000000000003', tenantId: 'projection-test' };
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);
beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  storage = createResponseStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.Conversation.deleteMany({});
    await mongoose.models.ResponseScope?.deleteMany({});
  });
  const reserved = await scoped(() =>
    storage.reserve({
      ...owner,
      responseId: 'resp_saved',
      requestKey: 'channel:run',
      fingerprint: 'request',
      agentId: 'agent',
      sourceKeyId: 'key',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: 'hello',
        background: true,
        store: true,
      }),
      conversationId: 'conversation',
      parentMessageId: 'root',
    }),
  );
  if (!reserved.ok) throw new Error('Reservation failed');
  stored = reserved.record;
  run = {
    tenantId: owner.tenantId,
    channelId: 'channel',
    agentId: 'agent',
    runId: 'run',
    laneId: 'lane',
    state: 'executing',
    sequence: 1,
    payloadHash: 'payload',
    receivedAt: 1000,
    principal: { userId: owner.userId, channelRevision: 'revision' },
    admission: {
      eventId: 'event',
      externalChannelId: 'C1',
      externalThreadKey: 'C1:1.0',
      externalMessageKey: 'C1:1.1',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      input: 'hello',
    },
    cancellationRequested: false,
    receipts: [],
    leaseEpoch: 1,
    leaseExpiresAt: Date.now() + 10000,
    execution: {
      protocol: 'responses',
      responseId: stored.responseId,
      requestId: 'run',
      conversationId: stored.conversationId,
      parentMessageId: stored.parentMessageId,
    },
  };
});
function fixture(
  readJob?: (responseId: string) => Promise<ChannelGenerationJob | undefined>,
  getRemoteAgentNames?: AgentMethods['getRemoteAgentNames'],
) {
  let authorized = true;
  const cancel = jest.fn(async () => {});
  const service = createBackgroundResponseService({
    storage,
    recoverTerminal: createResponseCompletion({
      storage,
      cleanupCheckpoint: async () => {},
      confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
      releaseExecution: createResponseExecutionRelease(GenerationJobManager),
    }).finish,
    authorize: async () => authorized,
    enqueue: async () => {
      throw new Error('Projection must not enqueue');
    },
    resolveContinuation: async () => {
      throw new Error('Projection must not rebuild history');
    },
    observe: async () => null,
    cancel,
  });
  return {
    project: createChannelResponseProjection({
      storage,
      readResponse: service.retrieve,
      cancelResponse: service.cancel,
      readJob,
      getRemoteAgentNames,
      now: () => 6000,
    }),
    cancel,
    revoke: () => {
      authorized = false;
    },
  };
}
async function publish(response: Response) {
  const result = await storage.publish(owner, stored.responseId, stored.revision, {
    status: response.status,
    responseJSON: JSON.stringify(response),
    generationCreatedAt: 1234,
  });
  if (!result.ok) throw new Error('Publication failed');
  stored = result.record;
}

it('carries a nonterminal recovery warning without publishing stale actions, output or enqueueing work', async () => {
  await scoped(async () => {
    await publish({
      ...buildPendingBackgroundResponse(stored),
      status: 'in_progress',
      recovery: 'execution_state_unavailable',
    });
    const f = fixture();
    const result = await f.project(run);
    expect(result.snapshot).toMatchObject({
      status: 'running',
      text: '',
      recovery: 'execution_state_unavailable',
    });
    expect(result.snapshot.pendingAction).toBeUndefined();
    expect(f.cancel).not.toHaveBeenCalled();
  });
});

it('projects only the canonical final assistant text and actual usage', () =>
  scoped(async () => {
    const f = fixture();
    const response: Response = {
      ...buildPendingBackgroundResponse(stored),
      status: 'completed',
      completed_at: 5,
      output: [
        {
          id: 'message',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: '# Final answer', annotations: [], logprobs: [] }],
        },
        {
          id: 'call',
          type: 'function_call',
          call_id: 'tool',
          name: 'private_tool',
          arguments: 'PRIVATE arguments',
          status: 'completed',
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
    };
    await publish(response);
    const result = await f.project(run);
    expect(result).toMatchObject({
      generationCreatedAt: 1234,
      snapshot: {
        responseId: 'resp_saved',
        status: 'completed',
        text: '# Final answer',
        elapsedMs: 4000,
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          cachedTokens: 3,
          reasoningTokens: 1,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(f.cancel).not.toHaveBeenCalled();
  }));

it('never presents intermediate output as the final Slack answer', () =>
  scoped(async () => {
    const f = fixture();
    await publish({
      ...buildPendingBackgroundResponse(stored),
      status: 'in_progress',
      output: [
        {
          id: 'message',
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [{ type: 'output_text', text: 'Still changing', annotations: [], logprobs: [] }],
        },
      ],
    });
    expect((await f.project(run)).snapshot).toMatchObject({ status: 'running', text: '' });
  }));

it('keeps a cancellation request running until the Responses runtime confirms settlement', () =>
  scoped(async () => {
    const f = fixture();
    await publish({ ...buildPendingBackgroundResponse(stored), status: 'in_progress' });
    run.cancellationRequested = true;
    expect((await f.project(run)).snapshot.status).toBe('running');
    expect(f.cancel).toHaveBeenCalledTimes(1);
    await publish({
      ...buildPendingBackgroundResponse(stored),
      status: 'cancelled',
      completed_at: 5,
    });
    expect((await f.project(run)).snapshot.status).toBe('cancelled');
  }));

it('honors current source credential authority before returning output', () =>
  scoped(async () => {
    const f = fixture();
    f.revoke();
    await expect(f.project(run)).rejects.toMatchObject({ code: 'execution_identity_changed' });
  }));

it.each(['responseId', 'conversationId', 'parentMessageId', 'generationCreatedAt'])(
  'rejects changed %s rather than reading the latest conversation output',
  (field) =>
    scoped(async () => {
      const f = fixture();
      run.execution = {
        ...run.execution!,
        [field]: field === 'generationCreatedAt' ? 5678 : 'other',
      };
      await expect(f.project(run)).rejects.toMatchObject({ code: 'execution_identity_changed' });
    }),
);

it.each(['expired', 'closed'] as const)(
  'retires a %s bound Response through cleanup identity without disclosing payload',
  (state) =>
    scoped(async () => {
      run.cancellationRequested = true;
      run.errorCode = 'channel_authority_changed';
      run.execution!.apiKeyId = 'key';
      if (state === 'expired')
        await mongoose.models.StoredResponse.updateOne(
          { responseId: stored.responseId },
          { $set: { expiredAt: new Date(0) } },
        );
      else {
        await mongoose.models.Conversation.create({
          user: owner.userId,
          tenantId: owner.tenantId,
          conversationId: stored.conversationId,
          endpoint: 'agents',
        });
        await expect(
          createMethods(mongoose).deleteConvos(
            owner.userId,
            { conversationId: stored.conversationId },
            {
              beforeDelete: async () => {
                throw new Error('erasure paused after scope closure');
              },
            },
          ),
        ).rejects.toThrow('erasure paused after scope closure');
      }
      expect(await storage.read(owner, stored.responseId)).toBeNull();
      const jobs = {
        getJob: jest.fn(async () => undefined),
        abortJob: jest.fn(),
        endWatch: jest.fn(),
        finishProviderTerminalPersistence: jest.fn(),
      };
      const retire = createChannelResponseRetirement({
        storage,
        recovery: { recoverResponse: jest.fn() },
        retireResponse: createResponseRetirement({ storage, jobs }),
      });
      await expect(retire(run)).resolves.toBe('stopped');
      expect(jobs.abortJob).not.toHaveBeenCalled();
    }),
);

it.each([
  { requestKey: 'foreign' },
  { sourceKeyId: 'foreign' },
  { parentMessageId: 'foreign' },
  { agentId: 'foreign' },
  { conversationId: 'foreign' },
])('refuses foreign cleanup binding metadata after expiry: %j', (change) =>
  scoped(async () => {
    run.cancellationRequested = true;
    run.errorCode = 'channel_authority_changed';
    run.execution!.apiKeyId = 'key';
    await mongoose.models.StoredResponse.collection.updateOne(
      { responseId: stored.responseId },
      { $set: { expiredAt: new Date(0), ...change } },
    );
    const retireResponse = jest.fn(async () => 'stopped' as const);
    const retire = createChannelResponseRetirement({
      storage,
      recovery: { recoverResponse: jest.fn() },
      retireResponse,
    });
    await expect(retire(run)).rejects.toMatchObject({ code: 'execution_identity_changed' });
    expect(retireResponse).not.toHaveBeenCalled();
  }),
);

it('preserves pending retirement when an expired generation has no drain proof', () =>
  scoped(async () => {
    run.cancellationRequested = true;
    run.errorCode = 'channel_authority_changed';
    run.execution!.apiKeyId = 'key';
    await mongoose.models.StoredResponse.updateOne(
      { responseId: stored.responseId },
      { $set: { expiredAt: new Date(0), generationCreatedAt: 1234 } },
    );
    const jobs = {
      getJob: jest.fn(async () => undefined),
      abortJob: jest.fn(),
      endWatch: jest.fn(),
      finishProviderTerminalPersistence: jest.fn(),
    };
    const retire = createChannelResponseRetirement({
      storage,
      recovery: { recoverResponse: jest.fn() },
      retireResponse: createResponseRetirement({ storage, jobs }),
    });
    await expect(retire(run)).resolves.toBe('pending');
    expect(jobs.abortJob).not.toHaveBeenCalled();
  }));

it.each([
  ['stopped', false],
  ['pending', true],
] as const)(
  'calls a run without a response %s while its key can start one: %s',
  (outcome, usable) =>
    scoped(async () => {
      run.cancellationRequested = true;
      run.errorCode = 'channel_authority_changed';
      run.leaseOwner = 'cleanup';
      run.execution = { ...run.execution!, protocol: 'responses', apiKeyId: 'key' };
      delete run.execution.responseId;
      const retire = createChannelResponseRetirement({
        storage,
        recovery: { recoverResponse: async () => null },
        isCredentialCurrent: async () => usable,
        retireResponse: jest.fn(),
      });
      await expect(retire(run)).resolves.toBe(outcome);
    }),
);

it('does not treat a cleanup metadata outage as successful retirement', () =>
  scoped(async () => {
    run.cancellationRequested = true;
    run.errorCode = 'channel_authority_changed';
    const retireResponse = jest.fn(async () => 'stopped' as const);
    const retire = createChannelResponseRetirement({
      storage: {
        readCleanupIdentity: async () => {
          throw new Error('cleanup store unavailable');
        },
      },
      recovery: { recoverResponse: jest.fn() },
      retireResponse,
    });
    await expect(retire(run)).rejects.toThrow('cleanup store unavailable');
    expect(retireResponse).not.toHaveBeenCalled();
  }));

describe('the answer so far', () => {
  const job = (overrides: Partial<ChannelGenerationJob['metadata']> = {}, createdAt = 1234) => ({
    createdAt,
    metadata: { ...owner, preview: 'The answer so', previewLength: 20, ...overrides },
  });
  const running = () =>
    publish({ ...buildPendingBackgroundResponse(stored), status: 'in_progress' });

  it("reads it from the run's own generation and never into the snapshot", () =>
    scoped(async () => {
      await running();
      const readJob = jest.fn(async () => job());
      const result = await fixture(readJob).project(run);
      expect(readJob).toHaveBeenCalledWith(stored.responseId);
      expect(result.live).toEqual({ text: 'The answer so', length: 20 });
      expect(result.snapshot).toMatchObject({ status: 'running', text: '' });
      expect(JSON.stringify(result.snapshot)).not.toContain('The answer so');
    }));

  it('says what the run does before it has written anything', () =>
    scoped(async () => {
      await running();
      const thinking = job({ preview: '', previewLength: 0, previewActivity: 'thinking' });
      const result = await fixture(async () => thinking).project(run);
      expect(result.live).toEqual({ text: '', length: 0, activity: 'thinking' });
    }));

  it('includes sanitized live tool tasks before text arrives', () =>
    scoped(async () => {
      await running();
      const withTasks = job({
        preview: '',
        previewLength: 0,
        previewActivity: 'tools',
        previewTasks: [{ id: 'tc-1', name: 'search_docs', status: 'in_progress' }],
      });
      const result = await fixture(async () => withTasks).project(run);
      expect(result.live).toEqual({
        text: '',
        length: 0,
        activity: 'tools',
        tasks: [{ id: 'tc-1', name: 'search_docs', status: 'in_progress' }],
      });
    }));

  it.each([
    ['another generation of the same stream', job({}, 999)],
    ['another owner', job({ userId: 'someone-else' })],
    ['another tenant', job({ tenantId: 'other-tenant' })],
    ['no text yet', job({ preview: undefined })],
    ['an empty text', job({ preview: '' })],
    ['no job', undefined],
  ])('shows nothing for %s', (_case, found) =>
    scoped(async () => {
      await running();
      expect((await fixture(async () => found).project(run)).live).toBeUndefined();
    }),
  );

  it('shows nothing once the response is final, and does not read the job', () =>
    scoped(async () => {
      await publish({
        ...buildPendingBackgroundResponse(stored),
        status: 'completed',
        completed_at: 5,
        output: [
          {
            id: 'message',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Done', annotations: [], logprobs: [] }],
          },
        ],
      });
      const readJob = jest.fn(async () => job());
      const result = await fixture(readJob).project(run);
      expect(result.live).toBeUndefined();
      expect(result.tasks).toBeUndefined();
      expect(result.snapshot.text).toBe('Done');
      expect(readJob).not.toHaveBeenCalled();
    }));

  it('projects terminal tool outcomes from response.output without reading the job', () =>
    scoped(async () => {
      await publish({
        ...buildPendingBackgroundResponse(stored),
        status: 'completed',
        completed_at: 5,
        output: [
          {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'tc-failed',
            name: 'search_docs',
            arguments: '{"q":"secret"}',
            status: 'completed',
          },
          {
            id: 'fco_1',
            type: 'function_call_output',
            call_id: 'tc-failed',
            output: 'Error: tool call failed: connection refused',
            status: 'completed',
          },
          {
            id: 'fc_2',
            type: 'function_call',
            call_id: 'tc-aborted',
            name: 'check_cache',
            arguments: '{}',
            status: 'incomplete',
          },
          {
            id: 'fc_3',
            type: 'function_call',
            call_id: 'tc-ok',
            name: 'fallback_docs',
            arguments: '{}',
            status: 'completed',
          },
          {
            id: 'fco_3',
            type: 'function_call_output',
            call_id: 'tc-ok',
            output: 'Recovered result',
            status: 'completed',
          },
          {
            id: 'message',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              { type: 'output_text', text: 'Recovered answer', annotations: [], logprobs: [] },
            ],
          },
        ],
      });
      const readJob = jest.fn(async () => job());
      const result = await fixture(readJob).project(run);
      expect(result.live).toBeUndefined();
      expect(await result.tasks?.()).toEqual([
        { id: 'tc-failed', name: 'search_docs', status: 'error' },
        { id: 'tc-aborted', name: 'check_cache', status: 'error' },
        { id: 'tc-ok', name: 'fallback_docs', status: 'complete' },
      ]);
      expect(result.snapshot.text).toBe('Recovered answer');
      expect(readJob).not.toHaveBeenCalled();
    }));

  const transfer = (id: string, target = 'child') => ({
    type: 'function_call' as const,
    id,
    call_id: id,
    name: `lc_transfer_to_${target}`,
    arguments: '{}',
    status: 'completed' as const,
  });

  it('does not count a transfer abandoned by the model before a fallback answer', () =>
    scoped(async () => {
      await publish({
        ...buildPendingBackgroundResponse(stored),
        status: 'completed',
        completed_at: 5,
        output: [transfer('abandoned')],
      });
      expect(await (await fixture().project(run)).tasks?.()).toEqual([
        { id: 'abandoned', name: 'Agent', status: 'error' },
      ]);
    }));

  /** Saves how a run ended the way its worker does, with the outcome of each handoff. */
  async function endWith(
    status: 'completed' | 'failed' | 'incomplete' | 'cancelled',
    response: Response,
    channelHandoffs: ResponseHandoff[] | undefined,
  ) {
    await running();
    const receipt = {
      generationCreatedAt: 1234,
      providerExecutionId: 'provider',
      status,
      responseJSON: JSON.stringify(response),
      channelHandoffs,
    };
    const prepared = await storage.prepareTerminal(
      owner,
      stored.responseId,
      { execution: stored },
      receipt,
    );
    if (!prepared.ok) throw new Error('Preparation failed');
    const staged = await storage.stageTerminal(
      owner,
      stored.responseId,
      { execution: prepared.record },
      receipt,
      { receipt },
    );
    if (!staged.ok) throw new Error('Staging failed');
    const saved = await storage.finishTerminal(
      owner,
      stored.responseId,
      staged.record.revision,
      receipt,
    );
    if (!saved.ok) throw new Error('Publication failed');
    return saved.record;
  }

  it('names a handoff target only while the asking person may see the Agent', () =>
    scoped(async () => {
      const agent = await mongoose.models.Agent.create({
        id: 'child',
        name: 'Team Writer',
        author: new mongoose.Types.ObjectId(),
        provider: 'openAI',
        model: 'test',
      });
      const viewer = new mongoose.Types.ObjectId(owner.userId);
      const calls = new Map([['handoff', transfer('handoff')]]);
      await endWith(
        'completed',
        {
          ...buildPendingBackgroundResponse(stored),
          status: 'completed',
          completed_at: 5,
          output: [transfer('handoff')],
        },
        handoffOutcomes(calls, [{ toolCallId: 'handoff', targetAgentId: 'child' }]),
      );
      const read = createMethods(mongoose).getRemoteAgentNames;
      const { project } = fixture(undefined, read);
      const title = async () => (await (await project(run)).tasks?.())?.[0].name;
      /** The card of a running answer, once the read for its target has answered. */
      const card = async () => {
        let answered: ReturnType<typeof read> | undefined;
        const titles = createHandoffTitles(owner, (...query) => (answered = read(...query)));
        const parts = [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: { id: 'handoff', name: 'lc_transfer_to_child', args: '{}' },
          },
        ];
        const shown = () => answerTasks(parts, titles.name)[0].name;
        expect(shown()).toBe('Agent');
        await new Promise((resolve) => setImmediate(resolve));
        await answered;
        return shown();
      };
      expect(await title()).toBe('Agent');
      expect(await card()).toBe('Agent');
      const grant = await mongoose.models.AclEntry.create({
        principalType: PrincipalType.USER,
        principalId: viewer,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        permBits: PermissionBits.VIEW,
        grantedBy: viewer,
        grantedAt: new Date(),
      });
      expect(await title()).toBe('Team Writer');
      expect(await card()).toBe('Team Writer');
      await mongoose.models.AclEntry.updateOne(
        { _id: grant._id },
        { resourceType: ResourceType.REMOTE_AGENT },
      );
      expect(await title()).toBe('Team Writer');
      await mongoose.models.AclEntry.updateOne({ _id: grant._id }, { permBits: 0 });
      expect(await title()).toBe('Agent');
      await mongoose.models.AclEntry.updateOne(
        { _id: grant._id },
        { permBits: PermissionBits.VIEW },
      );
      await runAsSystem(() =>
        mongoose.models.Agent.updateOne({ _id: agent._id }, { tenantId: 'other' }).exec(),
      );
      expect(await title()).toBe('Agent');
      expect(await card()).toBe('Agent');
      await runAsSystem(() =>
        mongoose.models.Agent.updateOne({ _id: agent._id }, { tenantId: owner.tenantId }).exec(),
      );
      expect(await title()).toBe('Team Writer');
      await runAsSystem(() => mongoose.models.Agent.deleteOne({ _id: agent._id }).exec());
      expect(await title()).toBe('Agent');
    }));

  it.each(['completed', 'failed', 'incomplete', 'cancelled'] as const)(
    'closes only executed handoffs as complete after a %s answer',
    (status) =>
      scoped(async () => {
        const calls = [transfer('switch'), transfer('abandoned')];
        const whole: Response = {
          ...buildPendingBackgroundResponse(stored),
          status: 'completed',
          completed_at: 5,
          output: calls,
        };
        const stopped = stoppedOutput(whole.output);
        const response = {
          completed: whole,
          incomplete: incompleteResponse(whole, 'length'),
          cancelled: stoppedResponse(whole, stopped),
          failed: failedResponse(whole, stopped, { type: 'server_error', message: 'Failed' }),
        }[status];
        if (status !== 'completed') expect(response.output).toEqual([]);
        const record = await endWith(
          status,
          response,
          handoffOutcomes(new Map(calls.map((call) => [call.id, call])), [
            { toolCallId: 'switch', targetAgentId: 'child' },
          ]),
        );
        expect(record.responseJSON).not.toContain('Writer');
        const { project } = fixture(undefined, async () => new Map([['child', 'Writer']]));
        expect(await (await project(run)).tasks?.()).toEqual([
          { id: 'switch', name: 'Writer', status: 'complete' },
          { id: 'abandoned', name: 'Writer', status: 'error' },
        ]);
        for (const settings of [{ mode: 'off' }, { taskDisplayMode: 'off' }]) {
          const result = await project(run, channelPreviewConfigSchema.parse(settings));
          expect(JSON.stringify(await result.tasks?.())).not.toContain('Writer');
        }
      }),
  );

  const skipped = { server: 'files', status: 'mcp_unavailable', skipped: true } as const;
  it.each<[string, Partial<Response>, object]>([
    [
      'the reason of a failed run',
      { status: 'failed', reason: 'model_sign_in' },
      { failureCode: 'model_sign_in', retryable: undefined },
    ],
    [
      'a failure that may pass as retryable',
      { status: 'failed', reason: 'model_busy' },
      { failureCode: 'model_busy', retryable: true },
    ],
    [
      'a run that never started as retryable',
      {
        status: 'failed',
        error: { type: 'server_error', code: 'not_started_in_time', message: 'Not started.' },
      },
      { failureCode: 'not_started_in_time', failureReason: undefined, retryable: true },
    ],
    [
      'no reason it does not know',
      { status: 'failed', reason: 'of_a_newer_server' as Response['reason'] },
      { failureCode: undefined, retryable: true },
    ],
    [
      'what a plugin said about a message it refused, cut to a length',
      {
        status: 'failed',
        reason: 'plugin_refused',
        error: { type: 'invalid_request', code: 'plugin_refused', message: 'x'.repeat(600) },
      },
      { failureCode: 'plugin_refused', failureReason: 'x'.repeat(500), retryable: undefined },
    ],
    [
      'a failed check of a plugin as retryable, without its message',
      {
        status: 'failed',
        reason: 'plugin_check_failed',
        error: { type: 'invalid_request', code: 'plugin_check_failed', message: 'Not checked.' },
      },
      { failureCode: 'plugin_check_failed', failureReason: undefined, retryable: true },
    ],
    [
      'the tools an answer did without',
      { status: 'completed', mcp: [skipped, { server: 'docs', status: 'ready' }] },
      { toolsLeftOut: 'tool_unavailable' },
    ],
    [
      'nothing left out when every tool loaded',
      { status: 'completed', mcp: [{ server: 'docs', status: 'ready' }] },
      { toolsLeftOut: undefined },
    ],
  ])('projects %s', (_name, result, expected) =>
    scoped(async () => {
      await publish({
        ...buildPendingBackgroundResponse(stored),
        completed_at: 5,
        ...result,
      });
      const { snapshot } = await fixture(jest.fn(async () => job())).project(run);
      for (const [key, value] of Object.entries(expected))
        expect(snapshot[key as keyof typeof snapshot]).toBe(value);
    }),
  );

  it.each([
    ['max_output_tokens', 'completed'],
    ['max_tool_calls', 'completed'],
    ['content_filter', 'completed'],
    ['other', 'failed'],
  ] as const)('answers with what a run wrote until it ended early (%s)', (reason, status) =>
    scoped(async () => {
      await publish({
        ...buildPendingBackgroundResponse(stored),
        status: 'incomplete',
        completed_at: null,
        incomplete_details: { reason },
        output: [
          {
            id: 'message',
            type: 'message',
            role: 'assistant',
            status: 'incomplete',
            content: [{ type: 'output_text', text: 'Half an', annotations: [], logprobs: [] }],
          },
        ],
      });
      const { snapshot } = await fixture(jest.fn(async () => job())).project(run);
      expect(snapshot).toMatchObject({ status, text: 'Half an' });
      expect(snapshot.incomplete).toBe(status === 'completed' ? reason : undefined);
      expect(snapshot.retryable).toBe(status === 'failed' ? true : undefined);
    }),
  );

  it('shows nothing while a cancellation is requested', () =>
    scoped(async () => {
      await running();
      run.cancellationRequested = true;
      const readJob = jest.fn(async () => job());
      expect((await fixture(readJob).project(run)).live).toBeUndefined();
      expect(readJob).not.toHaveBeenCalled();
    }));

  it("keeps the run's state when the job store cannot be read", () =>
    scoped(async () => {
      await running();
      const result = await fixture(async () => {
        throw new Error('store down');
      }).project(run);
      expect(result.live).toBeUndefined();
      expect(result.snapshot.status).toBe('running');
    }));

  it('reports a length no shorter than the text it carries', () =>
    scoped(async () => {
      await running();
      const result = await fixture(async () => job({ previewLength: undefined })).project(run);
      expect(result.live).toEqual({ text: 'The answer so', length: 13 });
    }));
});
