const { Tools, StepEvents } = require('librechat-data-provider');

// Mock all dependencies before requiring the module
jest.mock('nanoid', () => ({
  nanoid: jest.fn(() => 'mock-id'),
}));

jest.mock('@librechat/api', () => ({
  stampToolRating: jest.requireActual('@librechat/api').stampToolRating,
  getEditSource: jest.requireActual('@librechat/api').getEditSource,
  getReplacer: jest.requireActual('@librechat/api').getReplacer,
  collectGoogleThoughtSignatures: (...args) =>
    jest.requireActual('@librechat/api').collectGoogleThoughtSignatures(...args),
  captureResponseAccountingUsage: (...args) =>
    jest.requireActual('@librechat/api').captureResponseAccountingUsage(...args),
  writeGuarded: (res, chunk) => {
    if (res.writableEnded === true || res.destroyed === true) {
      return false;
    }
    res.write(chunk);
    return true;
  },
  sendEvent: jest.fn(),
  writeAttachmentEvent: jest.fn(),
  toAttachmentData: jest.requireActual('@librechat/api').toAttachmentData,
  createOwnedToolEndHandler: jest.fn((callback) => ({ handle: callback })),
  getAttachmentOwnership: jest.fn((metadata) => {
    const agentId = metadata?.executingAgentId ?? metadata?.agentId ?? metadata?.agent_id;
    const stepId = metadata?.stepId;
    return {
      ...(typeof agentId === 'string' && agentId.length > 0 ? { agentId } : {}),
      ...(typeof stepId === 'string' && stepId.length > 0 ? { stepId } : {}),
    };
  }),
  GenerationJobManager: {
    emitAttachment: jest.requireActual('@librechat/api').GenerationJobManager.emitAttachment,
    emitChunk: jest.fn().mockResolvedValue(undefined),
  },
  HOST_FILE_AUTHORING_ARTIFACT_KEY: '__librechat_file_authoring',
  MODEL_ONLY_ARTIFACT_KEY: jest.requireActual('@librechat/api').MODEL_ONLY_ARTIFACT_KEY,
  getToolInputValidationDetails: jest.fn((result, validationError) =>
    validationError != null
      ? {
          toolName: result.tool_call.name,
          reason: 'option_label_too_long',
          fieldPath: validationError.fieldPath,
        }
      : null,
  ),
  isCodeArtifactToolOutput: jest.requireActual('@librechat/api').isCodeArtifactToolOutput,
  omitReasoningReplayFromDelta: jest.requireActual('@librechat/api').omitReasoningReplayFromDelta,
  isCodeSessionToolName: jest.requireActual('@librechat/api').isCodeSessionToolName,
  priceUsageEvent: jest.requireActual('@librechat/api').priceUsageEvent,
  recordContextUsage: jest.requireActual('@librechat/api').recordContextUsage,
  getProviderImage: jest.requireActual('@librechat/api').getProviderImage,
  deliverImages: jest.requireActual('@librechat/api').deliverImages,
  enqueueMCPFileArtifacts: (...args) =>
    jest.requireActual('@librechat/api').enqueueMCPFileArtifacts(...args),
  createMCPStreamAttachmentEmitter: (...args) =>
    jest.requireActual('@librechat/api').createMCPStreamAttachmentEmitter(...args),
  createMCPResponsesAttachmentEmitter: (...args) =>
    jest.requireActual('@librechat/api').createMCPResponsesAttachmentEmitter(...args),
  nameSubagentServers: jest.requireActual('@librechat/api').nameSubagentServers,
  bufferSubagentUpdate: jest.requireActual('@librechat/api').bufferSubagentUpdate,
  createToolTimingAdapter: jest.requireActual('@librechat/api').createToolTimingAdapter,
  stampCommandExecutor: jest.requireActual('@librechat/api').stampCommandExecutor,
  stampSkillId: jest.requireActual('@librechat/api').stampSkillId,
  createToolExecuteHandler: jest.fn(() => ({ handle: jest.fn() })),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  getMessageId: jest.fn(),
  ToolEndHandler: jest.fn(),
  handleToolCalls: jest.fn(),
}));

jest.mock('~/server/services/Files/Citations', () => ({
  processFileCitations: jest.fn(),
}));

jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  /* `runPreviewFinalize` is the runtime pairing for `finalize` (defined
   * alongside processCodeOutput in process.js). The callback wires
   * the deferred render through it; reproduce the basic happy-path here so the
   * SSE-emit assertions still work. The catch/defensive-updateFile
   * branch is unit-tested directly against the real helper in
   * process.spec.js — exercising it here would add test coupling
   * without coverage benefit. */
  runPreviewFinalize: ({ finalize, onResolved }) => {
    if (typeof finalize !== 'function') {
      return;
    }
    finalize()
      .then((updated) => {
        if (!updated || !onResolved) {
          return;
        }
        onResolved(updated);
      })
      .catch(() => {
        /* swallowed in the mock — see process.spec.js for catch coverage */
      });
  },
}));

jest.mock('~/server/services/Files/Code/preflight', () => ({
  preflightCodeOutputBatch: jest.fn(async ({ artifact }) =>
    (artifact.files ?? [])
      .filter((file) => file.inherited !== true)
      .map((file) => ({
        file,
        sessionId: file.storage_session_id ?? artifact.session_id,
      })),
  ),
}));

jest.mock('~/server/services/Tools/credentials', () => ({
  loadAuthValues: jest.fn(),
}));

jest.mock('~/server/services/Files/retention', () => ({ getRetentionExpiry: jest.fn() }));
jest.mock('~/server/services/Files/process', () => ({
  saveBase64Image: jest.fn(),
}));

describe('resumable event generation fencing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('forwards the originating job epoch with run-step events', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const data = {
      id: 'step-1',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-1', name: 'approval_probe', args: '{}' }],
      },
    };
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });

    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, data);

    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'conversation-1',
      { event: GraphEvents.ON_RUN_STEP, data },
      { expectedCreatedAt: 1234 },
    );
  });

  it('keeps a tool result and its input at full size in the content parts LibreChat persists', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    /** Far beyond any cap the SDK's provider-only projection would apply. */
    const output = 'r'.repeat(600_000);
    const args = { query: 'q'.repeat(120_000) };
    const { contentParts, stepMap, aggregateContent } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent,
      contentParts,
      stepMap,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });
    const step = {
      id: 'step-full-size',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-full-size', name: 'fetch', args: JSON.stringify(args) }],
      },
    };

    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, step);
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(GraphEvents.ON_RUN_STEP_COMPLETED, {
      result: {
        id: step.id,
        index: 0,
        tool_call: { id: 'call-full-size', name: 'fetch', args, output },
      },
    });

    expect(contentParts).toHaveLength(1);
    expect(contentParts[0].tool_call.output).toBe(output);
    expect(contentParts[0].tool_call.args).toEqual(args);
    expect(JSON.stringify(contentParts[0])).not.toContain('[truncated:');
  });

  it('publishes a hidden sequential agent snapshot without recording or forwarding it', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const onSnapshot = jest.fn(async () => undefined);
    const contextUsageSink = { latest: null, count: 0, onSnapshot };
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
      contextUsageSink,
      usageEmitSink: [],
    });

    await handlers[GraphEvents.ON_CONTEXT_USAGE].handle(
      GraphEvents.ON_CONTEXT_USAGE,
      { contextBudget: 1000, remainingContextTokens: 400 },
      {
        hide_sequential_outputs: true,
        last_agent_id: 'agent-final',
        langgraph_node: 'agent-intermediate',
      },
    );

    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(contextUsageSink).toMatchObject({ latest: null, count: 0 });
    expect(GenerationJobManager.emitChunk).not.toHaveBeenCalled();
  });

  it('records a context snapshot and notifies the sink before forwarding it', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    let releaseSnapshot;
    const onSnapshot = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseSnapshot = resolve;
        }),
    );
    const contextUsageSink = { latest: null, count: 0, onSnapshot };
    const usageEmitSink = [{ input_tokens: 10 }];
    /** The call this snapshot already accounts for: a later tool-limit stop counts
     *  the results of the calls missing from this set. */
    const contentParts = [
      { type: 'text', text: 'answering' },
      { type: 'tool_call', tool_call: { id: 'call_1', name: 'grep' } },
    ];
    const data = { contextBudget: 1000, remainingContextTokens: 400 };
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      contentParts,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
      contextUsageSink,
      usageEmitSink,
    });

    let settled = false;
    const handled = handlers[GraphEvents.ON_CONTEXT_USAGE]
      .handle(GraphEvents.ON_CONTEXT_USAGE, data, { hide_sequential_outputs: false })
      .then(() => {
        settled = true;
      });
    await Promise.resolve();

    expect(contextUsageSink).toMatchObject({
      latest: data,
      count: 1,
      latestUsageIndex: 1,
      latestToolCallIds: new Set(['call_1']),
    });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    releaseSnapshot();
    await handled;
    expect(settled).toBe(true);
    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'conversation-1',
      { event: GraphEvents.ON_CONTEXT_USAGE, data },
      { expectedCreatedAt: 1234 },
    );
  });

  it('resolves MCP identity from a function-shaped root tool call', async () => {
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const resolveMcpServerName = jest.fn(() => 'server');
    const data = {
      id: 'step-function-tool',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [
          {
            id: 'call-function-tool',
            function: { name: 'lookup_mcp_server', arguments: '{}' },
          },
        ],
      },
    };
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      resolveMcpServerName,
    });

    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, data, {
      agent_id: 'lazy-agent',
    });

    expect(resolveMcpServerName).toHaveBeenCalledWith('lookup_mcp_server', 'lazy-agent');
    expect(data.stepDetails.tool_calls[0]).toEqual(
      expect.objectContaining({ name: 'lookup_mcp_server', mcpServerName: 'server' }),
    );
  });

  it('publishes root event-child progress through the child activity transport', async () => {
    const { nanoid } = require('nanoid');
    nanoid.mockReturnValueOnce('invocation-1').mockReturnValueOnce('invocation-2');
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const publish = jest.fn().mockResolvedValue(undefined);
    const data = {
      id: 'step-1',
      index: 0,
      stepDetails: { type: 'message_creation' },
    };
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'event-thread',
      jobCreatedAt: 1234,
      eventChildActivity: {
        runId: 'event-thread',
        parentRunId: 'parent-conversation',
        subagentRunId: 'delivery-1',
        subagentType: 'agent-1',
        subagentAgentId: 'agent-1',
        parentAgentId: 'director',
        publish,
      },
    });

    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, data);
    await Promise.resolve();
    await Promise.resolve();

    const firstUpdate = publish.mock.calls[0][0];
    expect(firstUpdate).toEqual(
      expect.objectContaining({
        runId: 'event-thread',
        parentRunId: 'parent-conversation',
        subagentRunId: 'delivery-1',
        phase: 'run_step',
        activityEventId: expect.stringMatching(/^delivery-1:.+:0$/),
        data,
      }),
    );
    expect(firstUpdate).not.toHaveProperty('activitySequence');

    const resumedPublish = jest.fn().mockResolvedValue(undefined);
    const resumedHandlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'event-thread',
      jobCreatedAt: 1234,
      eventChildActivity: {
        runId: 'event-thread',
        parentRunId: 'parent-conversation',
        subagentRunId: 'delivery-1',
        subagentType: 'agent-1',
        subagentAgentId: 'agent-1',
        parentAgentId: 'director',
        publish: resumedPublish,
      },
    });
    await resumedHandlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, data);
    await Promise.resolve();
    await Promise.resolve();
    expect(resumedPublish.mock.calls[0][0].activityEventId).not.toBe(firstUpdate.activityEventId);
  });

  it('publishes tool preparation and handoff into event-child activity', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const publish = jest.fn().mockResolvedValue(undefined);
    const { contentParts, stepMap, aggregateContent } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent,
      contentParts,
      stepMap,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'event-thread',
      eventChildActivity: {
        runId: 'event-thread',
        parentRunId: 'parent-conversation',
        subagentRunId: 'child-1',
        subagentType: 'researcher',
        subagentAgentId: 'agent-1',
        parentAgentId: 'director',
        publish,
      },
    });
    const step = {
      id: 'step-child',
      index: 0,
      type: 'tool_calls',
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-child', name: 'query', args: '{}' }],
      },
    };
    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, step);
    await handlers[GraphEvents.ON_RUN_STEP_DELTA].handle(GraphEvents.ON_RUN_STEP_DELTA, {
      id: 'step-child',
      observed_at: 100,
      delta: { type: 'tool_calls', tool_calls: [{ id: 'call-child', index: 0, args: '{' }] },
    });
    await handlers[StepEvents.ON_TOOL_CALLS_DISPATCHED].handle(
      StepEvents.ON_TOOL_CALLS_DISPATCHED,
      {
        dispatched_at: 500,
        toolCalls: [{ id: 'call-child', name: 'query', stepId: 'step-child' }],
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(publish.mock.calls.map(([value]) => value.phase)).toEqual([
      'run_step',
      'tool_preparation',
      'run_step_delta',
      'tool_calls_dispatched',
    ]);
    expect(publish.mock.calls[1][0].data).toEqual({
      id: 'step-child',
      index: 0,
      toolCallId: 'call-child',
      observed_at: 100,
    });
    expect(publish.mock.calls[3][0].data.toolCalls[0]).not.toHaveProperty('args');
  });

  it('folds child dispatch and result into the parent-owned subagent tool part', async () => {
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const aggregators = new Map();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      subagentAggregatorsByToolCallId: aggregators,
    });
    const base = {
      parentToolCallId: 'parent-call',
      parentRunId: 'parent-run',
      subagentRunId: 'child-run',
      subagentType: 'researcher',
      subagentAgentId: 'child-agent',
      runId: 'parent-run',
    };
    for (const event of [
      {
        phase: 'run_step',
        data: {
          id: 'child-step',
          index: 0,
          type: 'tool_calls',
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'child-call', name: 'query', args: '{}' }],
          },
        },
      },
      {
        phase: 'tool_preparation',
        data: { id: 'child-step', toolCallId: 'child-call', observed_at: 100 },
      },
      {
        phase: 'tool_calls_dispatched',
        data: {
          dispatched_at: 500,
          toolCalls: [{ id: 'child-call', stepId: 'child-step', name: 'query' }],
        },
      },
      {
        phase: 'run_step_completed',
        data: {
          result: {
            id: 'child-step',
            index: 0,
            type: 'tool_call',
            completed_at: 540,
            tool_call: { id: 'child-call', name: 'query', args: '{}', output: 'ok', progress: 1 },
          },
        },
      },
    ]) {
      await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(GraphEvents.ON_SUBAGENT_UPDATE, {
        ...base,
        ...event,
      });
    }
    expect(jest.requireMock('@librechat/data-schemas').logger.warn).not.toHaveBeenCalled();
    expect(aggregators.get('parent-call')?.contentParts[0]?.tool_call).toMatchObject({
      id: 'child-call',
      toolPreparationStartedAt: 100,
      toolPreparationDurationMs: 400,
      toolDispatchedAt: 500,
      toolExecutionDurationMs: 40,
      output: 'ok',
    });
  });

  it('retains a duplicate steering boundary between parallel child tools and shifted text', async () => {
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const aggregators = new Map();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      subagentAggregatorsByToolCallId: aggregators,
    });
    const base = {
      parentToolCallId: 'nested-parent-call',
      parentRunId: 'child-run',
      subagentRunId: 'nested-run',
      subagentType: 'researcher',
      subagentAgentId: 'nested-agent',
      runId: 'parent-run',
      depth: 2,
    };
    const part = {
      type: 'steer',
      steer: 'Use the revised sources',
      steerId: 'steer-1',
      clientSteerId: 'client-steer-1',
      createdAt: 1234,
    };
    const boundary = {
      phase: 'steer_applied',
      data: { index: 2, steerId: part.steerId, clientSteerId: part.clientSteerId, part },
    };
    for (const update of [
      {
        phase: 'run_step',
        data: {
          id: 'parallel-tools',
          index: 0,
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [
              { id: 'query-1', name: 'query', args: '{}', mcpServerName: 'search' },
              { id: 'query-2', name: 'query', args: '{}' },
            ],
          },
        },
      },
      boundary,
      {
        phase: 'run_step',
        data: { id: 'after-step', index: 3, stepDetails: { type: 'message_creation' } },
      },
      {
        phase: 'message_delta',
        data: { id: 'after-step', delta: { content: [{ type: 'text', text: 'after' }] } },
      },
      boundary,
    ]) {
      await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(GraphEvents.ON_SUBAGENT_UPDATE, {
        ...base,
        ...update,
      });
    }
    const aggregator = aggregators.get(base.parentToolCallId);
    expect(aggregator.contentParts).toHaveLength(4);
    expect(aggregator.contentParts[0].tool_call).toMatchObject({
      id: 'query-1',
      mcpServerName: 'search',
    });
    expect(aggregator.contentParts[1].tool_call.id).toBe('query-2');
    expect(aggregator.contentParts[2]).toEqual(part);
    expect(aggregator.contentParts[3]).toMatchObject({ type: 'text', text: 'after' });
    expect(aggregator.stepMap.get('after-step').index).toBe(3);
    expect(aggregator.contentParts.filter((content) => content?.type === 'steer')).toHaveLength(1);
    expect(jest.requireMock('@librechat/data-schemas').logger.warn).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, NaN, Infinity])('ignores invalid steering index %s', async (index) => {
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const aggregators = new Map();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      subagentAggregatorsByToolCallId: aggregators,
    });
    await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(GraphEvents.ON_SUBAGENT_UPDATE, {
      parentToolCallId: 'parent-call',
      phase: 'steer_applied',
      data: { index, part: { type: 'steer', steer: 'guidance' } },
    });
    expect(aggregators.get('parent-call').contentParts).toEqual([]);
  });

  it('forwards the originating job epoch with deferred attachments', () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { createAttachmentEmitter } = require('../callbacks');
    const attachment = { file_id: 'file-1', status: 'ready' };
    const emitAttachment = createAttachmentEmitter({
      res: { write: jest.fn() },
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });

    emitAttachment(attachment);

    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'conversation-1',
      { event: 'attachment', data: attachment },
      { expectedCreatedAt: 1234 },
    );
  });
});

describe('createPtcProgressEmitter', () => {
  const ptcEvent = {
    tool_call_id: 'call_ptc',
    call_id: 'call_ptc:0',
    name: 'read_file',
    status: 'running',
    args: 'path=a.ts',
  };

  beforeEach(() => jest.clearAllMocks());

  it('emits the inner tool-call event on the resumable job stream', () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { createPtcProgressEmitter } = require('../callbacks');
    const emit = createPtcProgressEmitter({
      res: { write: jest.fn() },
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });

    emit(ptcEvent);

    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'conversation-1',
      { event: StepEvents.ON_PTC_TOOL_CALL, data: ptcEvent },
      { expectedCreatedAt: 1234 },
    );
  });

  it('writes to the live response when no stream id is in play', () => {
    const { sendEvent } = require('@librechat/api');
    const { createPtcProgressEmitter } = require('../callbacks');
    const res = { write: jest.fn(), headersSent: true, writableEnded: false };
    const emit = createPtcProgressEmitter({ res });

    emit(ptcEvent);

    expect(sendEvent).toHaveBeenCalledWith(res, {
      event: StepEvents.ON_PTC_TOOL_CALL,
      data: ptcEvent,
    });
  });

  it('absorbs a rejected resumable emit instead of leaving an unhandled rejection', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { createPtcProgressEmitter } = require('../callbacks');
    GenerationJobManager.emitChunk.mockRejectedValueOnce(new Error('transport down'));
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);

    const emit = createPtcProgressEmitter({
      res: { write: jest.fn() },
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });

    expect(() => emit(ptcEvent)).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
  });

  it('drops the event once the response has closed', () => {
    const { sendEvent } = require('@librechat/api');
    const { createPtcProgressEmitter } = require('../callbacks');
    const emit = createPtcProgressEmitter({
      res: { write: jest.fn(), headersSent: true, writableEnded: true },
    });

    emit(ptcEvent);

    expect(sendEvent).not.toHaveBeenCalled();
  });
});

describe('createToolEndCallback', () => {
  let req, res, artifactPromises, createToolEndCallback;
  let logger;

  beforeEach(() => {
    jest.clearAllMocks();

    // Get the mocked logger
    logger = require('@librechat/data-schemas').logger;

    // Now require the module after all mocks are set up
    const callbacks = require('../callbacks');
    createToolEndCallback = callbacks.createToolEndCallback;

    req = {
      user: { id: 'user123' },
    };
    res = {
      headersSent: false,
      write: jest.fn(),
    };
    artifactPromises = [];
  });

  it('keeps the file citation when streaming its preview rejects', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { processFileCitations } = require('~/server/services/Files/Citations');
    const citation = { file_id: 'citation' };
    processFileCitations.mockResolvedValueOnce(citation);
    GenerationJobManager.emitChunk.mockRejectedValueOnce(new Error('preview unavailable'));
    const callback = createToolEndCallback({ req, res, artifactPromises, streamId: 'stream' });

    await callback({ output: { artifact: { [Tools.file_search]: {} } } }, {});
    await expect(Promise.all(artifactPromises)).resolves.toEqual([citation]);
    // Let any unhandled rejection reach the test runner.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('preserves separate owners for final search artifacts with repeated tool-call IDs', async () => {
    const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
    for (const agentId of ['agent-a', 'agent-b']) {
      await toolEndCallback(
        {
          output: {
            tool_call_id: 'call_0',
            artifact: {
              [Tools.web_search]: {
                turn: 0,
                organic: [{ link: `https://example.com/${agentId}` }],
              },
            },
          },
        },
        { run_id: 'run456', thread_id: 'thread789', agent_id: agentId },
      );
    }
    const results = await Promise.all(artifactPromises);
    expect(
      results.map((attachment) => ({
        owner: attachment.agentId,
        link: attachment[Tools.web_search].organic[0].link,
      })),
    ).toEqual([
      { owner: 'agent-a', link: 'https://example.com/agent-a' },
      { owner: 'agent-b', link: 'https://example.com/agent-b' },
    ]);
  });

  it.each(
    ['createToolEndCallback', 'createResponsesToolEndCallback'].flatMap((factoryName) => [
      [factoryName, true],
      [factoryName, false],
    ]),
  )(
    '%s persists original images with model images enabled: %s',
    async (factoryName, modelImagesEnabled) => {
      const { saveBase64Image } = require('~/server/services/Files/process');
      saveBase64Image.mockResolvedValue({ file_id: 'original-image' });
      const callback = require('../callbacks')[factoryName]({ req, res, artifactPromises });
      const content = modelImagesEnabled
        ? [{ type: 'image_url', image_url: { url: 'data:image/png;base64,model' } }]
        : [];
      const artifact = {
        content,
        imageAttachments: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,original' } },
        ],
      };
      await callback(
        { output: { name: 'flux', tool_call_id: 'image-call', artifact } },
        { run_id: 'run-image', thread_id: 'thread-image', provider: 'anthropic' },
      );
      await Promise.all(artifactPromises);
      expect(saveBase64Image).toHaveBeenCalledWith(
        'data:image/png;base64,original',
        expect.objectContaining({ req, endpoint: 'anthropic', toolName: 'flux' }),
      );
      expect(artifact.content).toBe(content);
    },
  );

  it('emits authenticated Remote Agent URLs for every generated image', async () => {
    const { saveBase64Image } = require('~/server/services/Files/process');
    const { writeAttachmentEvent } = require('@librechat/api');
    saveBase64Image
      .mockResolvedValueOnce({
        file_id: 'image-1',
        filename: 'first.png',
        filepath: '/images/user/first.png',
        type: 'image/png',
      })
      .mockResolvedValueOnce({
        file_id: 'image-2',
        filename: 'second.webp',
        filepath: '/images/user/second.webp',
        type: 'image/webp',
      });
    res.headersSent = true;
    res.writableEnded = false;
    const tracker = { nextSequence: jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2) };
    const callback = require('../callbacks').createResponsesToolEndCallback({
      req,
      res,
      tracker,
      artifactPromises,
    });

    await callback(
      {
        output: {
          name: 'stable-diffusion',
          tool_call_id: 'image-call',
          artifact: {
            content: [
              { type: 'image_url', image_url: { url: 'data:image/png;base64,first' } },
              { type: 'image_url', image_url: { url: 'data:image/webp;base64,second' } },
            ],
          },
        },
      },
      { run_id: 'run-image', thread_id: 'thread-image', provider: 'anthropic' },
    );
    await Promise.all(artifactPromises);

    expect(writeAttachmentEvent.mock.calls.map((call) => call[2])).toEqual([
      expect.objectContaining({
        file_id: 'image-1',
        url: '/api/agents/v1/files/image-1/content',
      }),
      expect.objectContaining({
        file_id: 'image-2',
        type: 'image/webp',
        url: '/api/agents/v1/files/image-2/content',
      }),
    ]);
  });

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s hands each saved image to the code queue of the agent that generated it',
    async (factoryName) => {
      const { saveBase64Image } = require('~/server/services/Files/process');
      saveBase64Image.mockResolvedValue({ file_id: 'generated-image', type: 'image/png' });
      const queueGeneratedFile = jest.fn();
      const callback = require('../callbacks')[factoryName]({
        req,
        res,
        artifactPromises,
        queueGeneratedFile,
      });
      const metadata = {
        run_id: 'run-image',
        thread_id: 'thread-image',
        executingAgentId: 'agent-a',
      };
      await callback(
        {
          output: {
            name: 'image_gen_oai',
            tool_call_id: 'image-call',
            artifact: {
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,image' } }],
            },
          },
        },
        metadata,
      );

      expect(queueGeneratedFile).toHaveBeenCalledTimes(1);
      const [saved, owner] = queueGeneratedFile.mock.calls[0];
      expect(owner).toBe(metadata);
      await expect(saved).resolves.toMatchObject({ file_id: 'generated-image' });
    },
  );

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s reports failed image delivery without repeating the action or dropping saved siblings',
    async (factoryName) => {
      const { createToolExecuteHandler } = jest.requireActual('@librechat/api');
      const { isFailedToolOutput } = require('librechat-data-provider');
      const { saveBase64Image } = require('~/server/services/Files/process');
      const toolEndCallback = require('../callbacks')[factoryName]({ req, res, artifactPromises });
      const reference = {
        name: 'render_mcp_studio',
        tool_call_id: 'chart',
        content: 'Chart ready',
        artifact: {
          content: [{ type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }],
        },
      };
      await toolEndCallback({ output: reference }, {});
      expect(reference.content).toBe('Chart ready');
      const saved = '26874ff7-c8a1-4d34-a1b0-7ba2374b3b69';
      for (const status of ['success', 'mcp', 'partial', 'error', 'filtered']) {
        const partial = status === 'partial';
        const name = status === 'success' ? 'image_gen_oai' : 'render_mcp_studio';
        const images = partial ? ['good', 'broken'] : ['broken'];
        saveBase64Image.mockImplementation(async (url) => {
          if (url.endsWith('broken')) throw new Error('ENOSPC /private/provider-key');
          return { file_id: saved };
        });
        const tool = {
          name,
          invoke: async () => ({
            status: status === 'error' ? 'error' : 'success',
            content: status === 'success' ? 'Already displayed' : 'Ticket 123 created',
            artifact: {
              content: images.map((value) => ({
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,' + value },
              })),
            },
          }),
        };
        const filters = {
          toolArguments: {
            pii: {
              fields: ['output'],
              starterPatterns: [],
              customPatterns: [{ id: 'ticket', label: 'Ticket', regex: 'Ticket [0-9]+' }],
            },
          },
        };
        const handler = createToolExecuteHandler({
          loadTools: async () => ({
            loadedTools: [tool],
            refused: new Set(['denied']),
            configurable: status === 'filtered' ? { req: { config: { filters } } } : {},
          }),
          runFiles: { isActive: () => true, prepareTools: async () => {} },
          toolEndCallback,
        });
        const results = await new Promise((resolve, reject) =>
          handler.handle('on_tool_execute', {
            toolCalls: [
              { id: 'refused', name: 'denied', args: {} },
              { id: 'call', name, args: {} },
              { id: 'workspace', name: 'execute_code', args: { code: 'print(1)' } },
            ],
            agentId: 'child',
            executionContext: { depth: 1, ancestry: [], rootRunId: 'root', hookSessionId: 'child' },
            resolve,
            reject,
          }),
        );
        expect(results.map((entry) => entry.toolCallId)).toEqual(['refused', 'call', 'workspace']);
        expect(results[0].errorMessage).toContain('not found');
        expect(results[2].errorMessage).toContain('no isolated file workspace');
        const result = results[1];
        if (status === 'filtered') {
          expect(result.errorMessage).toContain('content_filter_block');
          expect(JSON.stringify(result)).not.toContain('Ticket 123');
          continue;
        }
        expect(result.status).toBe(status === 'error' ? 'error' : 'success');
        if (status === 'error') expect(result.errorKind).toBe('environment');
        const feedback = status === 'error' ? 'Error: ' + result.errorMessage : result.content;
        expect(isFailedToolOutput(feedback)).toBe(true);
        if (partial) expect(feedback).toContain(saved);
        if (status !== 'success') expect(feedback).toMatch(/shown[\s\S]*Ticket 123 created$/);
        expect(feedback).toMatch(partial ? /some images/i : /no image was shown/i);
        expect(JSON.stringify(result)).not.toMatch(/provider-key|private|Already displayed|broken/);
      }
      expect(await Promise.all(artifactPromises)).toContainEqual(
        expect.objectContaining({ file_id: saved }),
      );
    },
  );

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s hands the code queue a failed save as a failure, not as a missing image',
    async (factoryName) => {
      const { saveBase64Image } = require('~/server/services/Files/process');
      const outage = new Error('storage unavailable');
      saveBase64Image.mockRejectedValue(outage);
      const queueGeneratedFile = jest.fn();
      const callback = require('../callbacks')[factoryName]({
        req,
        res,
        artifactPromises,
        queueGeneratedFile,
      });
      await callback(
        {
          output: {
            name: 'image_gen_oai',
            tool_call_id: 'image-call',
            artifact: {
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,image' } }],
            },
          },
        },
        { run_id: 'run-image', thread_id: 'thread-image', executingAgentId: 'agent-a' },
      );

      const [saved] = queueGeneratedFile.mock.calls[0];
      await expect(saved).rejects.toBe(outage);
      /* The chat still treats it as an attachment that did not arrive. */
      await expect(artifactPromises[0]).resolves.toBeNull();
    },
  );

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s queues persisted MCP binary files for code execution alongside image artifacts',
    async (factoryName) => {
      const { saveBase64Image } = require('~/server/services/Files/process');
      saveBase64Image.mockResolvedValue({ file_id: 'img-1', type: 'image/png' });
      const queueGeneratedFile = jest.fn();
      const tracker = { nextSequence: jest.fn(() => 1) };
      const callback = require('../callbacks')[factoryName]({
        req,
        res,
        tracker,
        artifactPromises,
        queueGeneratedFile,
      });
      const metadata = {
        run_id: 'run-mcp',
        thread_id: 'thread-mcp',
        executingAgentId: 'agent-a',
      };
      await callback(
        {
          output: {
            name: 'download_mcp_docs',
            tool_call_id: 'mcp-call-1',
            artifact: {
              mcp_files: [
                {
                  file_id: 'mcp-pdf-1',
                  filename: 'report.pdf',
                  type: 'application/pdf',
                  filepath: '/uploads/user-1/mcp-pdf-1__report.pdf',
                },
              ],
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,image' } }],
            },
          },
        },
        metadata,
      );

      expect(queueGeneratedFile).toHaveBeenCalledTimes(2);
      await expect(queueGeneratedFile.mock.calls[0][0]).resolves.toMatchObject({
        file_id: 'mcp-pdf-1',
        filename: 'report.pdf',
      });
      expect(queueGeneratedFile.mock.calls[0][1]).toBe(metadata);
      const settled = await Promise.all(artifactPromises);
      expect(settled[0]).toMatchObject({
        file_id: 'mcp-pdf-1',
        filename: 'report.pdf',
        toolCallId: 'mcp-call-1',
        messageId: 'run-mcp',
        conversationId: 'thread-mcp',
      });
      expect(saveBase64Image).toHaveBeenCalledWith(
        'data:image/png;base64,image',
        expect.objectContaining({ toolName: 'download_mcp_docs' }),
      );
      expect(settled[1]).toMatchObject({ file_id: 'img-1' });
    },
  );

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s preserves memory payloads and their execution owner',
    async (factoryName) => {
      const toolEndCallback = require('../callbacks')[factoryName]({ req, res, artifactPromises });
      await toolEndCallback(
        {
          output: {
            tool_call_id: 'call_0',
            artifact: {
              [Tools.memory]: {
                key: 'project',
                type: 'update',
                value: 'owned',
              },
            },
          },
        },
        {
          run_id: 'run456',
          thread_id: 'thread789',
          agent_id: 'outer-agent',
          executingAgentId: 'agent-a',
          stepId: 'step-memory-1',
        },
      );

      const [attachment] = await Promise.all(artifactPromises);
      expect(attachment).toMatchObject({
        type: Tools.memory,
        toolCallId: 'call_0',
        agentId: 'agent-a',
        stepId: 'step-memory-1',
        [Tools.memory]: { key: 'project', type: 'update', value: 'owned' },
      });
    },
  );

  it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
    '%s preserves distinct UI owners when provider tool-call IDs repeat',
    async (factoryName) => {
      const { getAttachmentOwnership, writeAttachmentEvent } = require('@librechat/api');
      const tracker = { nextSequence: jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2) };
      res.headersSent = true;
      res.writableEnded = false;
      const toolEndCallback = require('../callbacks')[factoryName]({
        req,
        res,
        tracker,
        artifactPromises,
      });

      for (const [agentId, stepId] of [
        ['agent-a', 'step-a'],
        ['agent-b', 'step-b'],
      ]) {
        await toolEndCallback(
          {
            output: {
              tool_call_id: 'call_0',
              artifact: {
                [Tools.ui_resources]: {
                  data: [{ uri: `ui://${agentId}`, resourceId: agentId }],
                },
              },
            },
          },
          {
            run_id: 'run456',
            thread_id: 'thread789',
            executingAgentId: agentId,
            stepId,
          },
        );
      }

      const results = await Promise.all(artifactPromises);
      expect(
        results.map(({ agentId, stepId, toolCallId, ui_resources }) => ({
          agentId,
          stepId,
          toolCallId,
          resourceId: ui_resources[0].resourceId,
        })),
      ).toEqual([
        { agentId: 'agent-a', stepId: 'step-a', toolCallId: 'call_0', resourceId: 'agent-a' },
        { agentId: 'agent-b', stepId: 'step-b', toolCallId: 'call_0', resourceId: 'agent-b' },
      ]);
      expect(getAttachmentOwnership).toHaveBeenCalledTimes(2);

      if (factoryName === 'createResponsesToolEndCallback') {
        expect(writeAttachmentEvent.mock.calls.map((call) => call[2])).toEqual(results);
      } else {
        const emitted = res.write.mock.calls.map(([event]) =>
          JSON.parse(event.match(/^event: attachment\ndata: (.+)\n\n$/)[1]),
        );
        expect(emitted).toEqual(results);
      }
    },
  );

  describe('image_url artifact content', () => {
    const imageOutput = (artifact) => ({
      name: 'read_file',
      tool_call_id: 'call_read',
      artifact: {
        ...artifact,
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
      },
    });

    beforeEach(() => {
      res.headersSent = true;
      res.writableEnded = false;
      require('~/server/services/Files/process').saveBase64Image.mockResolvedValue({
        file_id: 'file_img',
        filename: 'read_file_img_mock-id',
        filepath: '/images/read_file_img_mock-id.png',
        type: 'image/png',
      });
    });

    it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
      '%s keeps a model-only image out of the chat',
      async (factoryName) => {
        const { MODEL_ONLY_ARTIFACT_KEY, writeAttachmentEvent } = require('@librechat/api');
        const { saveBase64Image } = require('~/server/services/Files/process');
        const tracker = { nextSequence: jest.fn(() => 1) };
        const queueGeneratedFile = jest.fn();
        const toolEndCallback = require('../callbacks')[factoryName]({
          req,
          res,
          tracker,
          artifactPromises,
          queueGeneratedFile,
        });

        for (let read = 0; read < 3; read++) {
          await toolEndCallback(
            { output: imageOutput({ [MODEL_ONLY_ARTIFACT_KEY]: true }) },
            { run_id: 'run456', thread_id: 'thread789' },
          );
        }

        expect(artifactPromises).toHaveLength(0);
        expect(saveBase64Image).not.toHaveBeenCalled();
        expect(queueGeneratedFile).not.toHaveBeenCalled();
        expect(res.write).not.toHaveBeenCalled();
        expect(writeAttachmentEvent).not.toHaveBeenCalled();
      },
    );

    it.each(['createToolEndCallback', 'createResponsesToolEndCallback'])(
      '%s still attaches an image the tool did not mark as model-only',
      async (factoryName) => {
        const { saveBase64Image } = require('~/server/services/Files/process');
        const tracker = { nextSequence: jest.fn(() => 1) };
        const toolEndCallback = require('../callbacks')[factoryName]({
          req,
          res,
          tracker,
          artifactPromises,
        });

        await toolEndCallback(
          { output: imageOutput({}) },
          { run_id: 'run456', thread_id: 'thread789' },
        );

        const [attachment] = await Promise.all(artifactPromises);
        expect(saveBase64Image).toHaveBeenCalledTimes(1);
        expect(attachment).toMatchObject({ file_id: 'file_img', toolCallId: 'call_read' });
      },
    );
  });

  describe('ui_resources artifact handling', () => {
    it('should process ui_resources artifact and return attachment when headers not sent', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: [
              { type: 'button', label: 'Click me' },
              { type: 'input', placeholder: 'Enter text' },
            ],
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);

      // Wait for all promises to resolve
      const results = await Promise.all(artifactPromises);

      // When headers are not sent, it returns attachment without writing
      expect(res.write).not.toHaveBeenCalled();

      const attachment = results[0];
      expect(attachment).toEqual({
        type: Tools.ui_resources,
        messageId: 'run456',
        toolCallId: 'tool123',
        conversationId: 'thread789',
        [Tools.ui_resources]: [
          { type: 'button', label: 'Click me' },
          { type: 'input', placeholder: 'Enter text' },
        ],
      });
    });

    it('should write to response when headers are already sent', async () => {
      res.headersSent = true;
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: [{ type: 'carousel', items: [] }],
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);
      const results = await Promise.all(artifactPromises);

      expect(res.write).toHaveBeenCalled();
      expect(results[0]).toEqual({
        type: Tools.ui_resources,
        messageId: 'run456',
        toolCallId: 'tool123',
        conversationId: 'thread789',
        [Tools.ui_resources]: [{ type: 'carousel', items: [] }],
      });
    });

    it('should handle errors when processing ui_resources', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      // Mock res.write to throw an error
      res.headersSent = true;
      res.write.mockImplementation(() => {
        throw new Error('Write failed');
      });

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: [{ type: 'test' }],
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);
      const results = await Promise.all(artifactPromises);

      expect(logger.error).toHaveBeenCalledWith(
        'Error processing artifact content:',
        expect.any(Error),
      );
      expect(results[0]).toBeNull();
    });

    it('should handle multiple artifacts including ui_resources', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: [{ type: 'chart', data: [] }],
          },
          [Tools.web_search]: {
            results: ['result1', 'result2'],
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);
      const results = await Promise.all(artifactPromises);

      // Both ui_resources and web_search should be processed
      expect(artifactPromises).toHaveLength(2);
      expect(results).toHaveLength(2);

      // Check ui_resources attachment
      const uiResourceAttachment = results.find((r) => r?.type === Tools.ui_resources);
      expect(uiResourceAttachment).toBeTruthy();
      expect(uiResourceAttachment[Tools.ui_resources]).toEqual([{ type: 'chart', data: [] }]);

      // Check web_search attachment
      const webSearchAttachment = results.find((r) => r?.type === Tools.web_search);
      expect(webSearchAttachment).toBeTruthy();
      expect(webSearchAttachment[Tools.web_search]).toEqual({
        results: ['result1', 'result2'],
      });
    });

    it('should not process artifacts when output has no artifacts', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const output = {
        tool_call_id: 'tool123',
        content: 'Some regular content',
        // No artifact property
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);

      expect(artifactPromises).toHaveLength(0);
      expect(res.write).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('should handle empty ui_resources data object', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: [],
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);
      const results = await Promise.all(artifactPromises);

      expect(results[0]).toEqual({
        type: Tools.ui_resources,
        messageId: 'run456',
        toolCallId: 'tool123',
        conversationId: 'thread789',
        [Tools.ui_resources]: [],
      });
    });

    it('should handle ui_resources with complex nested data', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const complexData = {
        0: {
          type: 'form',
          fields: [
            { name: 'field1', type: 'text', required: true },
            { name: 'field2', type: 'select', options: ['a', 'b', 'c'] },
          ],
          nested: {
            deep: {
              value: 123,
              array: [1, 2, 3],
            },
          },
        },
      };

      const output = {
        tool_call_id: 'tool123',
        artifact: {
          [Tools.ui_resources]: {
            data: complexData,
          },
        },
      };

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output }, metadata);
      const results = await Promise.all(artifactPromises);

      expect(results[0][Tools.ui_resources]).toEqual(complexData);
    });

    it('should handle when output is undefined', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback({ output: undefined }, metadata);

      expect(artifactPromises).toHaveLength(0);
      expect(res.write).not.toHaveBeenCalled();
    });

    it('should handle when data parameter is undefined', async () => {
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });

      const metadata = {
        run_id: 'run456',
        thread_id: 'thread789',
      };

      await toolEndCallback(undefined, metadata);

      expect(artifactPromises).toHaveLength(0);
      expect(res.write).not.toHaveBeenCalled();
    });
  });

  describe('code execution deferred-preview emit', () => {
    /* The deferred-preview code-execution flow emits the attachment twice over
     * SSE: the initial emit with `status: 'pending'` and the current run's
     * messageId, the deferred render with the resolved record. The preview update emit
     * must use the CURRENT run's messageId (not the persisted DB one)
     * because `processCodeOutput` intentionally preserves the original
     * `messageId` on cross-turn filename reuse — `getCodeGeneratedFiles`
     * needs that for prior-turn priming.
     *
     * Codex P1 review on PR #12957: shipping `updated.messageId`
     * straight from the DB record routed preview-update patches to the wrong
     * message slot, leaving the current turn's pending chip stuck. */

    const { processCodeOutput } = require('~/server/services/Files/Code/process');
    const { preflightCodeOutputBatch } = require('~/server/services/Files/Code/preflight');

    function makeCodeExecutionEvent({
      runId,
      threadId,
      toolCallId,
      fileId,
      name,
      toolName = 'execute_code',
      hostFileAuthoring = false,
      created,
      codeExecutionContext,
    }) {
      return {
        output: {
          name: toolName,
          tool_call_id: toolCallId,
          artifact: {
            ...(hostFileAuthoring ? { __librechat_file_authoring: true } : {}),
            ...(created === undefined ? {} : { created }),
            path: name,
            session_id: 'sess-1',
            files: [{ id: fileId, name, session_id: 'sess-1' }],
          },
        },
        metadata: { run_id: runId, thread_id: threadId, codeExecutionContext },
      };
    }

    /** Parse the SSE frame `res.write` produces back to a payload object. */
    function parseSseAttachment(call) {
      const frame = call[0];
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      return JSON.parse(dataLine.slice('data: '.length));
    }

    it('the preview update emit uses the current run messageId, not the persisted DB messageId (cross-turn filename reuse)', async () => {
      /* Simulate turn-2 reusing `output.csv` from turn-1. The DB record
       * surfaced by `updateFile` carries the original `turn-1-msg`
       * messageId; the runtime emit must rewrite to `turn-2-msg`. */
      res.headersSent = true;
      const finalize = jest.fn().mockResolvedValue({
        file_id: 'fid-shared',
        filename: 'output.csv',
        filepath: '/uploads/output.csv',
        type: 'text/csv',
        conversationId: 'thread789',
        messageId: 'turn-1-original-msg', // persisted DB id (older turn)
        status: 'ready',
        text: '<table></table>',
        textFormat: 'html',
      });
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-shared',
          filename: 'output.csv',
          filepath: '/uploads/output.csv',
          type: 'text/csv',
          conversationId: 'thread789',
          messageId: 'turn-2-current-run', // runtime overlay (current turn)
          toolCallId: 'tool-2',
          status: 'pending',
          text: null,
          textFormat: null,
        },
        finalize,
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'turn-2-current-run',
        threadId: 'thread789',
        toolCallId: 'tool-2',
        fileId: 'fid-shared',
        name: 'output.csv',
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      // Wait one more tick so the fire-and-forget finalize() chain settles.
      await new Promise((resolve) => setImmediate(resolve));

      // Two SSE writes: the initial emit (pending) and the deferred render (ready).
      expect(res.write).toHaveBeenCalledTimes(2);
      const phase1 = parseSseAttachment(res.write.mock.calls[0]);
      const phase2 = parseSseAttachment(res.write.mock.calls[1]);

      // Initial emit already used the runtime messageId (sourced from result.file).
      expect(phase1.messageId).toBe('turn-2-current-run');
      expect(phase1.status).toBe('pending');

      /* The preview update MUST also route to the current run's messageId so the
       * frontend's `useAttachmentHandler` upserts under the same
       * messageAttachmentsMap slot as the initial emit. Routing to
       * `turn-1-original-msg` would land the patch on a stale message
       * and leave turn-2's pending chip stuck. */
      expect(phase2.messageId).toBe('turn-2-current-run');
      expect(phase2.file_id).toBe('fid-shared');
      expect(phase2.status).toBe('ready');
      expect(phase2.text).toBe('<table></table>');
      expect(phase2.toolCallId).toBe('tool-2');
      /* Wire-shape parity with the initial emit: preview update emits the full updated
       * record so the client doesn't see one shape on the initial emit and a
       * narrower projection on the deferred render. (Codex audit on PR #12957
       * Finding 1.) */
      expect(phase2.filename).toBe('output.csv');
      expect(phase2.filepath).toBe('/uploads/output.csv');
      expect(phase2.type).toBe('text/csv');
      expect(phase2.conversationId).toBe('thread789');
      expect(phase2.textFormat).toBe('html');
    });

    it('the preview update emit is skipped when finalize resolves to null (no DB update happened)', async () => {
      res.headersSent = true;
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-1',
          filename: 'data.xlsx',
          filepath: '/uploads/data.xlsx',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          messageId: 'run-1',
          toolCallId: 'tool-1',
          status: 'pending',
        },
        finalize: jest.fn().mockResolvedValue(null),
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-1',
        threadId: 'thread-1',
        toolCallId: 'tool-1',
        fileId: 'fid-1',
        name: 'data.xlsx',
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      await new Promise((resolve) => setImmediate(resolve));

      // Only the initial emit fired; preview update noop'd because finalize returned null.
      expect(res.write).toHaveBeenCalledTimes(1);
    });

    it('the preview update emit is skipped when the response stream has already closed', async () => {
      res.headersSent = true;
      /* Hand-rolled deferred so we can hold finalize() open until
       * AFTER setting `res.writableEnded = true`. Otherwise the mock
       * resolves synchronously, the .then() runs in the same microtask
       * queue as the artifactPromises await, and writableEnded is set
       * too late. */
      let resolveFinalize;
      const finalizeDeferred = new Promise((resolve) => {
        resolveFinalize = resolve;
      });
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-1',
          filename: 'data.xlsx',
          filepath: '/uploads/data.xlsx',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          messageId: 'run-1',
          toolCallId: 'tool-1',
          status: 'pending',
        },
        finalize: jest.fn().mockReturnValue(finalizeDeferred),
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-1',
        threadId: 'thread-1',
        toolCallId: 'tool-1',
        fileId: 'fid-1',
        name: 'data.xlsx',
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      // Simulate the response closing AFTER the initial emit fires but BEFORE
      // the deferred render lands. The frontend's polling path will catch the
      // resolved record on its next tick.
      res.writableEnded = true;
      // Now resolve finalize and let the .then() chain run.
      resolveFinalize({
        file_id: 'fid-1',
        filename: 'data.xlsx',
        messageId: 'run-1',
        status: 'ready',
        text: '<x/>',
        textFormat: 'html',
      });
      await new Promise((resolve) => setImmediate(resolve));

      // Initial emit wrote; preview update noop'd because writableEnded.
      expect(res.write).toHaveBeenCalledTimes(1);
    });

    it('does not call finalize for a non-office file (no preview expected)', async () => {
      res.headersSent = true;
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-txt',
          filename: 'note.txt',
          filepath: '/uploads/note.txt',
          type: 'text/plain',
          messageId: 'run-1',
          toolCallId: 'tool-1',
          // No status — non-office files skip the deferred render entirely.
        },
        // No finalize key — caller should not call anything.
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-1',
        threadId: 'thread-1',
        toolCallId: 'tool-1',
        fileId: 'fid-txt',
        name: 'note.txt',
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      await new Promise((resolve) => setImmediate(resolve));

      expect(res.write).toHaveBeenCalledTimes(1);
    });

    it('processes create_file sandbox artifacts like code execution outputs', async () => {
      res.headersSent = true;
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-created',
          filename: 'created.txt',
          filepath: '/uploads/created.txt',
          type: 'text/plain',
          conversationId: 'thread789',
          messageId: 'run-create',
          toolCallId: 'tool-create',
          status: 'pending',
        },
        finalize: jest.fn().mockResolvedValue({
          file_id: 'fid-created',
          filename: 'created.txt',
          filepath: '/uploads/created.txt',
          type: 'text/plain',
          conversationId: 'thread789',
          messageId: 'run-create',
          status: 'ready',
        }),
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-create',
        threadId: 'thread789',
        toolCallId: 'tool-create',
        fileId: 'fid-created',
        name: 'created.txt',
        toolName: 'create_file',
        hostFileAuthoring: true,
        created: true,
        codeExecutionContext: {
          baseUrl: 'https://code-stateful.example.com',
          executionProfile: 'stateful',
          executionRouteKey: `stateful:${'a'.repeat(32)}`,
        },
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      await new Promise((resolve) => setImmediate(resolve));

      expect(processCodeOutput).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'fid-created',
          name: 'created.txt',
          messageId: 'run-create',
          toolCallId: 'tool-create',
          conversationId: 'thread789',
          codeApiBaseUrl: 'https://code-stateful.example.com',
          executionProfile: 'stateful',
          executionRouteKey: `stateful:${'a'.repeat(32)}`,
        }),
      );
      expect(res.write).toHaveBeenCalledTimes(2);
      expect(parseSseAttachment(res.write.mock.calls[0]).workspaceChange).toEqual({
        profile: 'stateful',
        operation: 'created',
        path: 'created.txt',
      });
      expect(parseSseAttachment(res.write.mock.calls[1]).workspaceChange).toEqual({
        profile: 'stateful',
        operation: 'created',
        path: 'created.txt',
      });
      await expect(artifactPromises[0]).resolves.toEqual(
        expect.objectContaining({
          workspaceChange: {
            profile: 'stateful',
            operation: 'created',
            path: 'created.txt',
          },
        }),
      );
    });

    it('does not mark stateless file authoring outputs as stateful workspace changes', async () => {
      res.headersSent = true;
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-default',
          filename: 'default.txt',
          filepath: '/uploads/default.txt',
          type: 'text/plain',
          conversationId: 'thread789',
          messageId: 'run-default',
          toolCallId: 'tool-default',
          status: 'ready',
        },
      });

      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-default',
        threadId: 'thread789',
        toolCallId: 'tool-default',
        fileId: 'fid-default',
        name: 'default.txt',
        toolName: 'create_file',
        hostFileAuthoring: true,
        created: true,
        codeExecutionContext: {
          baseUrl: 'https://code-default.example.com',
          executionProfile: 'default',
        },
      });
      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(parseSseAttachment(res.write.mock.calls[0]).workspaceChange).toBeUndefined();
    });

    it('preserves stateful workspace changes in Open Responses attachment events', async () => {
      const { writeAttachmentEvent } = require('@librechat/api');
      const { createResponsesToolEndCallback } = require('../callbacks');
      res.headersSent = true;
      res.writableEnded = false;
      processCodeOutput.mockResolvedValue({
        file: {
          file_id: 'fid-responses',
          filename: 'summary.csv',
          filepath: '/uploads/summary.csv',
          type: 'text/csv',
          conversationId: 'thread789',
          messageId: 'run-responses',
          toolCallId: 'tool-responses',
          status: 'pending',
        },
        finalize: jest.fn().mockResolvedValue({
          file_id: 'fid-responses',
          filename: 'summary.csv',
          filepath: '/uploads/summary.csv',
          type: 'text/csv',
          conversationId: 'thread789',
          messageId: 'run-responses',
          status: 'ready',
        }),
      });

      const tracker = { nextSequence: jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2) };
      const toolEndCallback = createResponsesToolEndCallback({
        req,
        res,
        tracker,
        artifactPromises,
      });
      const event = makeCodeExecutionEvent({
        runId: 'run-responses',
        threadId: 'thread789',
        toolCallId: 'tool-responses',
        fileId: 'fid-responses',
        name: 'summary.csv',
        toolName: 'edit_file',
        hostFileAuthoring: true,
        created: false,
        codeExecutionContext: {
          baseUrl: 'https://code-stateful.example.com',
          executionProfile: 'stateful',
        },
      });
      event.output.artifact.path = 'reports/summary.csv';

      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);
      await new Promise((resolve) => setImmediate(resolve));

      expect(writeAttachmentEvent).toHaveBeenCalledTimes(2);
      expect(writeAttachmentEvent.mock.calls[0][2].workspaceChange).toEqual({
        profile: 'stateful',
        operation: 'updated',
        path: 'reports/summary.csv',
      });
      expect(writeAttachmentEvent.mock.calls[1][2].workspaceChange).toEqual({
        profile: 'stateful',
        operation: 'updated',
        path: 'reports/summary.csv',
      });
      await expect(artifactPromises[0]).resolves.toEqual(
        expect.objectContaining({
          workspaceChange: {
            profile: 'stateful',
            operation: 'updated',
            path: 'reports/summary.csv',
          },
        }),
      );
    });

    it('does not process arbitrary user tool artifacts named create_file as code outputs', async () => {
      res.headersSent = true;
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-user-create',
        threadId: 'thread789',
        toolCallId: 'tool-user-create',
        fileId: 'fid-user-created',
        name: 'created.txt',
        toolName: 'create_file',
      });

      await toolEndCallback({ output: event.output }, event.metadata);
      await Promise.all(artifactPromises);

      expect(processCodeOutput).not.toHaveBeenCalled();
      expect(res.write).not.toHaveBeenCalled();
    });

    it('rejects blocked generated bytes before queuing any persistence', async () => {
      const blocked = new Error('Generated file content blocked');
      preflightCodeOutputBatch.mockRejectedValueOnce(blocked);
      const toolEndCallback = createToolEndCallback({ req, res, artifactPromises });
      const event = makeCodeExecutionEvent({
        runId: 'run-blocked',
        threadId: 'thread-1',
        toolCallId: 'tool-blocked',
        fileId: 'fid-blocked',
        name: 'blocked.txt',
      });

      await expect(toolEndCallback({ output: event.output }, event.metadata)).rejects.toBe(blocked);

      expect(processCodeOutput).not.toHaveBeenCalled();
      expect(artifactPromises).toHaveLength(0);
      expect(res.write).not.toHaveBeenCalled();
    });

    it('rejects blocked generated bytes in the Responses callback before persistence', async () => {
      const blocked = new Error('Generated file content blocked');
      preflightCodeOutputBatch.mockRejectedValueOnce(blocked);
      const { createResponsesToolEndCallback } = require('../callbacks');
      const callback = createResponsesToolEndCallback({
        req,
        res,
        tracker: { nextSequence: jest.fn(() => 1) },
        artifactPromises,
      });
      const event = makeCodeExecutionEvent({
        runId: 'run-responses-blocked',
        threadId: 'thread-1',
        toolCallId: 'tool-responses-blocked',
        fileId: 'fid-responses-blocked',
        name: 'blocked.txt',
      });

      await expect(callback({ output: event.output }, event.metadata)).rejects.toBe(blocked);

      expect(processCodeOutput).not.toHaveBeenCalled();
      expect(artifactPromises).toHaveLength(0);
      expect(res.write).not.toHaveBeenCalled();
    });
  });
});

describe('tool dispatch timing', () => {
  it('forwards the SDK handoff and stores preparation and result intervals independently', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { GenerationJobManager } = require('@librechat/api');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, stepMap, aggregateContent } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'run',
    });
    const step = {
      id: 'step-1',
      index: 0,
      type: 'tool_calls',
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-1', name: 'query', args: '{}' }],
      },
    };
    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, step);
    await handlers[GraphEvents.ON_RUN_STEP_DELTA].handle(GraphEvents.ON_RUN_STEP_DELTA, {
      id: 'step-1',
      observed_at: 1_000,
      delta: { type: 'tool_calls', tool_calls: [{ id: 'call-1', index: 0, args: '{' }] },
    });
    const dispatched = {
      dispatched_at: 248_000,
      toolCalls: [{ id: 'call-1', name: 'query', stepId: 'step-1' }],
    };
    await handlers[StepEvents.ON_TOOL_CALLS_DISPATCHED].handle(
      StepEvents.ON_TOOL_CALLS_DISPATCHED,
      dispatched,
    );
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(GraphEvents.ON_RUN_STEP_COMPLETED, {
      result: {
        id: 'step-1',
        completed_at: 248_340,
        index: 0,
        tool_call: { id: 'call-1', name: 'query', args: '{}', output: 'ok' },
      },
    });
    await handlers[GraphEvents.ON_RUN_STEP_CLOSED].handle(GraphEvents.ON_RUN_STEP_CLOSED, {
      id: 'step-1',
      index: 0,
      type: 'tool_calls',
      status: 'completed',
      created_at: 1_000,
      closed_at: 248_340,
    });
    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'run',
      {
        event: StepEvents.ON_TOOL_PREPARATION,
        data: {
          id: 'step-1',
          index: 0,
          toolCallId: 'call-1',
          observed_at: 1_000,
        },
      },
      expect.anything(),
    );
    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'run',
      { event: StepEvents.ON_TOOL_CALLS_DISPATCHED, data: dispatched },
      expect.anything(),
    );
    expect(contentParts[0].tool_call).toMatchObject({
      runStepDurationMs: 247_340,
      runStepClosedAt: 248_340,
      toolPreparationDurationMs: 247_000,
      toolExecutionDurationMs: 340,
    });
  });

  it('keeps preparation across a new handler created after HITL approval', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, stepMap, aggregateContent } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      toolTimingReplayEvents: [
        {
          event: StepEvents.ON_TOOL_PREPARATION,
          data: {
            id: 'step-1',
            index: 0,
            toolCallId: 'call-1',
            observed_at: 1_000,
          },
        },
      ],
    });
    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, {
      id: 'step-1',
      index: 0,
      type: 'tool_calls',
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-1', name: 'query', args: '{}' }],
      },
    });
    await handlers[StepEvents.ON_TOOL_CALLS_DISPATCHED].handle(
      StepEvents.ON_TOOL_CALLS_DISPATCHED,
      { dispatched_at: 51_000, toolCalls: [{ id: 'call-1', name: 'query', stepId: 'step-1' }] },
    );
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(GraphEvents.ON_RUN_STEP_COMPLETED, {
      result: {
        id: 'step-1',
        index: 0,
        completed_at: 51_200,
        tool_call: { id: 'call-1', name: 'query', args: '{}', output: 'ok' },
      },
    });
    await handlers[GraphEvents.ON_RUN_STEP_CLOSED].handle(GraphEvents.ON_RUN_STEP_CLOSED, {
      id: 'step-1',
      index: 0,
      type: 'tool_calls',
      status: 'completed',
      created_at: 1_000,
      closed_at: 51_200,
    });
    expect(contentParts[0].tool_call).toMatchObject({
      toolPreparationDurationMs: 50_000,
      toolExecutionDurationMs: 200,
    });
  });
});

describe('tool rating', () => {
  it('keeps the rating on the stored call and sends it on', async () => {
    const { GenerationJobManager } = require('@librechat/api');
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'run',
    });
    aggregateContent({
      event: GraphEvents.ON_RUN_STEP,
      data: {
        id: 'step-1',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-1', name: 'query', args: '{}' }],
        },
      },
    });
    const data = { id: 'step-1', rating: { verdict: 'yes', probability: 0.9 } };
    await handlers[StepEvents.ON_TOOL_RATING].handle(StepEvents.ON_TOOL_RATING, data);
    expect(contentParts[0].tool_call.rating).toEqual(data.rating);
    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'run',
      { event: StepEvents.ON_TOOL_RATING, data },
      expect.anything(),
    );
  });
});

describe('tool input validation marker', () => {
  it('marks the streamed result and persisted content part out of band', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const toolInputValidationErrors = new Map([
      ['tool-1', { fieldPath: 'options[0].label', isLengthLimit: true }],
    ]);
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolInputValidationErrors,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
    });

    aggregateContent({
      event: GraphEvents.ON_RUN_STEP,
      data: {
        id: 'step-1',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'tool-1', name: 'ask_user_question', args: '{}' }],
        },
      },
    });

    const data = {
      result: {
        id: 'step-1',
        tool_call: {
          id: 'tool-1',
          name: 'ask_user_question',
          output:
            'Error processing tool: Received tool input did not match expected schema ' +
            '→ at options[0].label',
        },
      },
    };

    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      data,
      { run_id: 'run-1', thread_id: 'conversation-1' },
    );

    expect(data.result.tool_call.inputValidationError).toBe(true);
    expect(contentParts[0].tool_call.inputValidationError).toBe(true);
    expect(contentParts[0].tool_call.stepId).toBe('step-1');
    expect(toolInputValidationErrors.size).toBe(0);
  });

  it('does not mark successful output that resembles a schema error', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolInputValidationErrors: new Map(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
    });

    aggregateContent({
      event: GraphEvents.ON_RUN_STEP,
      data: {
        id: 'step-1',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'tool-1', name: 'ask_user_question', args: '{}' }],
        },
      },
    });

    const data = {
      result: {
        id: 'step-1',
        tool_call: {
          id: 'tool-1',
          name: 'ask_user_question',
          output: 'Received tool input did not match expected schema → at options[0].label',
        },
      },
    };

    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      data,
      { run_id: 'run-1', thread_id: 'conversation-1' },
    );

    expect(data.result.tool_call).not.toHaveProperty('inputValidationError');
    expect(contentParts[0].tool_call).not.toHaveProperty('inputValidationError');
    expect(contentParts[0].tool_call.stepId).toBe('step-1');
  });
});

describe('skill call identity', () => {
  const SKILL_ID = '6650f0c2a1b2c3d4e5f60718';
  const LOADED = 'Skill "release-notes" loaded. Follow the instructions below.';
  const skillStep = (id, calls) => ({
    id,
    index: 0,
    stepDetails: {
      type: 'tool_calls',
      tool_calls: calls.map((callId) => ({
        id: callId,
        name: 'skill',
        args: '{"skillName":"release-notes"}',
      })),
    },
  });
  const completion = (stepId, callId, output = LOADED) => ({
    result: {
      id: stepId,
      index: 0,
      type: 'tool_call',
      tool_call: { id: callId, name: 'skill', args: '{"skillName":"release-notes"}', output },
    },
  });

  it('stamps the skill a call loaded on the streamed result and the saved part', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const skillCalls = new Map([['call-skill', { stepId: 'step-skill', skillId: SKILL_ID }]]);
    const res = { write: jest.fn() };
    const handlers = getDefaultHandlers({
      res,
      contentParts,
      stepMap,
      aggregateContent,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      toolExecuteOptions: { skillCalls },
    });

    await handlers[GraphEvents.ON_RUN_STEP].handle(
      GraphEvents.ON_RUN_STEP,
      skillStep('step-skill', ['call-skill']),
    );
    const data = completion('step-skill', 'call-skill');
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      data,
    );

    expect(data.result.tool_call.skillId).toBe(SKILL_ID);
    expect(contentParts[0].tool_call).toMatchObject({
      id: 'call-skill',
      output: LOADED,
      skillId: SKILL_ID,
    });
    const { sendEvent } = require('@librechat/api');
    expect(sendEvent).toHaveBeenCalledWith(res, {
      event: GraphEvents.ON_RUN_STEP_COMPLETED,
      data: expect.objectContaining({
        result: expect.objectContaining({
          tool_call: expect.objectContaining({ skillId: SKILL_ID }),
        }),
      }),
    });
  });

  it('stamps nothing for a call its handler did not record or that ran in another step', async () => {
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      contentParts,
      stepMap,
      aggregateContent,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      toolExecuteOptions: {
        skillCalls: new Map([['call-other', { stepId: 'step-earlier', skillId: SKILL_ID }]]),
      },
    });

    await handlers[GraphEvents.ON_RUN_STEP].handle(
      GraphEvents.ON_RUN_STEP,
      skillStep('step-skill', ['call-failed', 'call-other']),
    );
    const failed = completion(
      'step-skill',
      'call-failed',
      'Error: Skill "release-notes" not found',
    );
    const other = completion('step-skill', 'call-other');
    for (const data of [failed, other]) {
      await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
        GraphEvents.ON_RUN_STEP_COMPLETED,
        data,
      );
    }

    expect(failed.result.tool_call).not.toHaveProperty('skillId');
    expect(other.result.tool_call).not.toHaveProperty('skillId');
    expect(contentParts.filter(Boolean).map((part) => part.tool_call.skillId)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("stamps a subagent's skill call in the update sent on and the saved transcript", async () => {
    const { GraphEvents } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const aggregators = new Map();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent: jest.fn(),
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      subagentAggregatorsByToolCallId: aggregators,
      toolExecuteOptions: {
        skillCalls: new Map([['child-skill', { stepId: 'child-step', skillId: SKILL_ID }]]),
      },
    });
    const base = {
      parentToolCallId: 'parent-call',
      parentRunId: 'parent-run',
      subagentRunId: 'child-run',
      subagentType: 'researcher',
      subagentAgentId: 'child-agent',
      runId: 'parent-run',
    };
    const completed = {
      ...base,
      phase: 'run_step_completed',
      data: completion('child-step', 'child-skill'),
    };

    await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(GraphEvents.ON_SUBAGENT_UPDATE, {
      ...base,
      phase: 'run_step',
      data: { ...skillStep('child-step', ['child-skill']), type: 'tool_calls' },
    });
    await handlers[GraphEvents.ON_SUBAGENT_UPDATE].handle(
      GraphEvents.ON_SUBAGENT_UPDATE,
      completed,
    );

    expect(completed.data.result.tool_call.skillId).toBe(SKILL_ID);
    expect(aggregators.get('parent-call')?.contentParts[0]?.tool_call).toMatchObject({
      id: 'child-skill',
      output: LOADED,
      skillId: SKILL_ID,
    });
  });
});

describe('isStreamWritable', () => {
  /* Direct parametric coverage of the predicate that gates SSE writes
   * in both the chat-completions and Open Responses callbacks. The
   * existing deferred-preview tests cover this indirectly via the
   * `writeAttachmentUpdate` writableEnded path; these tests pin down
   * each individual branch so a future modification (e.g. adding a
   * new condition) can't silently regress.
   * (Comprehensive review NIT on PR #12957.) */
  const { isStreamWritable } = require('../callbacks');

  it('returns true when streamId is truthy regardless of res state', () => {
    /* Resumable mode writes go to the job emitter; res state is
     * irrelevant. Even a closed res with no headers should not block. */
    expect(isStreamWritable(null, 'stream-1')).toBe(true);
    expect(isStreamWritable({ headersSent: false, writableEnded: true }, 'stream-1')).toBe(true);
    expect(isStreamWritable(undefined, 'stream-1')).toBe(true);
  });

  it('returns false when streamId is falsy and res is null/undefined', () => {
    expect(isStreamWritable(null, null)).toBe(false);
    expect(isStreamWritable(undefined, null)).toBe(false);
  });

  it('returns false when headers have not been sent yet', () => {
    expect(isStreamWritable({ headersSent: false, writableEnded: false }, null)).toBe(false);
  });

  it('returns false when the stream has already ended', () => {
    expect(isStreamWritable({ headersSent: true, writableEnded: true }, null)).toBe(false);
  });

  it('returns true on the happy path: headers sent, not ended, no streamId', () => {
    expect(isStreamWritable({ headersSent: true, writableEnded: false }, null)).toBe(true);
  });
});

describe('provider items and signed reasoning callbacks', () => {
  it('aggregates provider output items and signed reasoning without emitting them to clients', async () => {
    const { GenerationJobManager, sendEvent } = require('@librechat/api');
    const { GraphEvents, createContentAggregator } = jest.requireActual('@librechat/agents');
    const { getDefaultHandlers } = require('../callbacks');
    const { contentParts, stepMap, aggregateContent } = createContentAggregator();
    const handlers = getDefaultHandlers({
      res: { write: jest.fn() },
      aggregateContent,
      contentParts,
      stepMap,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
    });
    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, {
      id: 'step-tool',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-1', name: 'lookup', args: '{}' }],
      },
    });
    await handlers[GraphEvents.ON_RUN_STEP].handle(GraphEvents.ON_RUN_STEP, {
      id: 'step-msg',
      index: 1,
      stepDetails: { type: 'message_creation', message_creation: { message_id: 'm1' } },
    });
    jest.clearAllMocks();

    const providerItems = {
      origin: 'origin-digest',
      items: [{ id: 'rs_1', type: 'reasoning', encrypted_content: 'opaque' }],
    };
    const replay = {
      anthropic: { model: 'claude-test', blocks: [{ type: 'thinking', signature: 'SIG_1' }] },
    };

    await handlers[GraphEvents.ON_PROVIDER_OUTPUT_ITEMS].handle(
      GraphEvents.ON_PROVIDER_OUTPUT_ITEMS,
      { tool_calls: [{ id: 'call-1', providerItems }] },
    );
    expect(contentParts[0].tool_call.providerItems).toEqual(providerItems);
    expect(GenerationJobManager.emitChunk).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();

    await handlers[GraphEvents.ON_REASONING_DELTA].handle(GraphEvents.ON_REASONING_DELTA, {
      id: 'step-msg',
      delta: { content: [{ type: 'think', think: 'plan', provider_replay: replay }] },
    });
    const emitted = JSON.stringify(GenerationJobManager.emitChunk.mock.calls);
    expect(contentParts[1].provider_replay).toEqual(replay);
    expect(emitted).toContain('plan');
    expect(emitted).not.toContain('SIG_1');
  });
});
