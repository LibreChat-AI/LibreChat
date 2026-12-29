import {
  Constants,
  StepTypes,
  StepEvents,
  ContentTypes,
  ToolCallTypes,
} from 'librechat-data-provider';
import type { Agents, TMessage, EventSubmission } from 'librechat-data-provider';
import type { StepEvent, StepContext } from '../reducer';
import {
  reduceStep,
  flushResponses,
  resetStreamState,
  syncStreamMessage,
  createStreamState,
  subagentProgressKey,
} from '../reducer';
import { markApproval } from '../pending';

const user: TMessage = {
  messageId: 'user-1',
  conversationId: 'conv-1',
  parentMessageId: Constants.NO_PARENT as string,
  isCreatedByUser: true,
  text: 'Hello',
  sender: 'User',
};

const createContext = () => {
  let messages: TMessage[] = [user];
  const writes: TMessage[][] = [];
  const submission = {
    userMessage: user,
    isRegenerate: false,
    messages: [],
    conversation: { conversationId: 'conv-1' },
    initialResponse: { ...user, messageId: 'resp-1', isCreatedByUser: false, content: [] },
  } as unknown as EventSubmission;
  const ctx: StepContext = {
    submission,
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
      writes.push(next);
    },
  };
  return { ctx, writes, read: () => messages };
};

const textStep = (id: string, index: number): StepEvent => ({
  event: StepEvents.ON_RUN_STEP,
  data: {
    id,
    runId: 'resp-1',
    index,
    type: StepTypes.MESSAGE_CREATION,
    stepDetails: { type: StepTypes.MESSAGE_CREATION, message_creation: { message_id: id } },
    usage: null,
  },
});

const toolStep = (id: string, index: number, callId: string, name: string): StepEvent => ({
  event: StepEvents.ON_RUN_STEP,
  data: {
    id,
    runId: 'resp-1',
    index,
    type: StepTypes.TOOL_CALLS,
    stepDetails: {
      type: StepTypes.TOOL_CALLS,
      tool_calls: [{ id: callId, name, args: '', type: ToolCallTypes.TOOL_CALL }],
    },
    usage: null,
  },
});

const text = (id: string, value: string): StepEvent => ({
  event: StepEvents.ON_MESSAGE_DELTA,
  data: { id, delta: { content: [{ type: ContentTypes.TEXT, text: value }] } },
});

const responseContent = (messages: TMessage[]) =>
  messages.find((message) => message.messageId === 'resp-1')?.content;

describe('reduceStep', () => {
  it('places each part at its step index, leaving holes rather than shifting', () => {
    const state = createStreamState();
    const { ctx, read } = createContext();

    reduceStep(state, textStep('s2', 2), ctx);
    const effects = reduceStep(state, text('s2', 'later'), ctx);
    reduceStep(state, textStep('s0', 0), ctx);
    reduceStep(state, text('s0', 'first'), ctx);
    flushResponses(state, ctx, ['resp-1'], read());

    expect(effects).toEqual([{ type: 'flush', messageId: 'resp-1', messages: expect.any(Array) }]);
    const content = responseContent(read());
    expect(content).toHaveLength(3);
    expect(content?.[0]).toEqual({ type: ContentTypes.TEXT, text: 'first' });
    expect(content?.[1]).toBeUndefined();
    expect(content?.[2]).toEqual({ type: ContentTypes.TEXT, text: 'later' });
  });

  it.each(['failed', 'cancelled'] as const)(
    'routes a preliminary OAuth prompt to the live response and removes it on %s',
    (status) => {
      const state = createStreamState();
      const { ctx, read } = createContext();
      ctx.submission.initialResponse.messageId = 'placeholder';
      reduceStep(state, textStep('text', 0), ctx);
      reduceStep(state, text('text', 'Delegating'), ctx);
      reduceStep(state, toolStep('parent', 1, 'child', 'subagent'), ctx);
      const oauth = toolStep('oauth', 0, 'flow', 'oauth_mcp_one');
      if (oauth.event !== StepEvents.ON_RUN_STEP) throw new Error('Expected run step');
      oauth.data.runId = Constants.USE_PRELIM_RESPONSE_MESSAGE_ID;
      reduceStep(state, oauth, ctx);
      reduceStep(
        state,
        {
          event: StepEvents.ON_RUN_STEP_DELTA,
          data: {
            id: 'oauth',
            delta: {
              type: StepTypes.TOOL_CALLS,
              tool_calls: [{ id: 'flow', name: 'oauth_mcp_one', args: '' }],
              auth: 'https://example.com/authorize',
            },
          },
        },
        ctx,
      );
      reduceStep(state, text('text', ' now'), ctx);
      flushResponses(state, ctx, ['resp-1'], read());
      expect(responseContent(read())).toMatchObject([
        { type: ContentTypes.TEXT, text: 'Delegating now' },
        { type: ContentTypes.TOOL_CALL, tool_call: { id: 'child', name: 'subagent' } },
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'flow', auth: 'https://example.com/authorize' },
        },
      ]);
      expect(state.messages.has('placeholder')).toBe(false);
      reduceStep(
        state,
        {
          event: StepEvents.ON_RUN_STEP_CLOSED,
          data: {
            id: 'oauth',
            index: 0,
            type: StepTypes.TOOL_CALLS,
            status,
            created_at: 1000,
            closed_at: 1250,
          },
        },
        ctx,
      );
      expect(responseContent(read())).toMatchObject([
        { type: ContentTypes.TEXT, text: 'Delegating now' },
        { type: ContentTypes.TOOL_CALL, tool_call: { id: 'child', name: 'subagent' } },
      ]);
      expect(responseContent(read())).toHaveLength(2);
    },
  );

  it('puts a rating on the call of its step, and drops one for an unseen step', () => {
    const state = createStreamState();
    const { ctx, read } = createContext();
    const rate = (id: string, verdict: 'yes' | 'no'): StepEvent => ({
      event: StepEvents.ON_TOOL_RATING,
      data: { id, rating: { verdict } },
    });
    reduceStep(state, toolStep('s0', 0, 'one', 'find'), ctx);
    reduceStep(state, toolStep('s1', 1, 'two', 'find'), ctx);
    reduceStep(state, rate('s1', 'no'), ctx);
    reduceStep(state, rate('s9', 'yes'), ctx);
    const calls = responseContent(read())?.map((part) =>
      part?.type === ContentTypes.TOOL_CALL ? part.tool_call.rating : undefined,
    );
    expect(calls).toEqual([undefined, { verdict: 'no' }]);
  });

  it('holds deltas for an unseen step and replays them, in order, when it opens', () => {
    const state = createStreamState();
    const { ctx, writes, read } = createContext();

    expect(reduceStep(state, text('s0', 'a'), ctx)).toEqual([]);
    expect(reduceStep(state, text('s0', 'b'), ctx)).toEqual([]);
    expect(writes).toHaveLength(0);

    const effects = reduceStep(state, textStep('s0', 0), ctx);
    expect(effects.map((effect) => effect.type)).toEqual(['flush', 'flush']);
    flushResponses(state, ctx, ['resp-1'], read());
    expect(responseContent(read())?.[0]).toEqual({ type: ContentTypes.TEXT, text: 'ab' });
    expect(state.pendingDeltas.size).toBe(0);
  });

  it('reports side channels as effects without touching the message list', () => {
    const state = createStreamState();
    const { ctx, writes } = createContext();

    expect(
      reduceStep(
        state,
        { event: StepEvents.ON_SANDBOX_STARTING, data: { tool_call_id: 'call-1' } },
        ctx,
      ),
    ).toEqual([{ type: 'sandbox-starting', toolCallId: 'call-1' }]);
    expect(
      reduceStep(
        state,
        {
          event: StepEvents.ON_SUMMARIZE_START,
          data: { agentId: 'a' } as Agents.SummarizeStartEvent,
        },
        ctx,
      ),
    ).toEqual([{ type: 'announce', message: 'summarize_started' }]);
    const ptc = {
      tool_call_id: 'call-1',
      call_id: 'call-1:0',
      name: 'read_file',
      status: 'running' as const,
      runId: Constants.USE_PRELIM_RESPONSE_MESSAGE_ID as string,
    };
    expect(reduceStep(state, { event: StepEvents.ON_PTC_TOOL_CALL, data: ptc }, ctx)).toEqual([
      { type: 'ptc', event: ptc, parentMessageId: 'resp-1' },
    ]);
    expect(writes).toHaveLength(0);
  });

  it('passes on how far a tool is, for the response it belongs to, and writes nothing', () => {
    const state = createStreamState();
    const { ctx, writes } = createContext();
    const data = {
      tool_call_id: 'call-1',
      runId: Constants.USE_PRELIM_RESPONSE_MESSAGE_ID as string,
      progress: 1,
      total: 3,
    };
    expect(reduceStep(state, { event: StepEvents.ON_TOOL_PROGRESS, data }, ctx)).toEqual([
      { type: 'tool-progress', event: data, messageId: 'resp-1' },
    ]);
    expect(writes).toHaveLength(0);
  });

  it('passes on that an artifact has a new version, and ignores events it does not know', () => {
    const state = createStreamState();
    const { ctx, writes } = createContext();
    const data = { artifactId: 'one', version: 2, kind: 'html' as const, title: 'A', ask: 'ask' };
    expect(reduceStep(state, { event: StepEvents.ON_ARTIFACT_VERSION, data }, ctx)).toEqual([
      { type: 'artifact-version', event: data },
    ]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const newer: StepEvent = JSON.parse('{"event":"on_something_newer","data":{}}');
    expect(reduceStep(state, newer, ctx)).toEqual([]);
    expect(writes).toHaveLength(0);
    warn.mockRestore();
  });

  it.each(['path', 'file_path'])(
    'settles the sandbox signal and reports a skill authored with %s',
    (field) => {
      const state = createStreamState();
      const { ctx } = createContext();
      reduceStep(state, toolStep('t1', 0, 'call-1', 'create_file'), ctx);

      const effects = reduceStep(
        state,
        {
          event: StepEvents.ON_RUN_STEP_COMPLETED,
          data: {
            result: {
              id: 't1',
              index: 0,
              tool_call: {
                id: 'call-1',
                name: 'create_file',
                args: JSON.stringify({ [field]: 'skills/demo/SKILL.md' }),
                output: 'ok',
              },
            } as never,
          },
        },
        ctx,
      );

      expect(effects).toEqual([
        { type: 'sandbox-settled', toolCallId: 'call-1' },
        { type: 'skill-authored' },
      ]);
    },
  );

  it('buffers a subagent envelope until a sync shows its parent call', () => {
    const state = createStreamState();
    const { ctx } = createContext();
    const update = {
      runId: 'resp-1',
      subagentRunId: 'child-1',
      subagentType: 'self',
      subagentAgentId: 'child',
      parentAgentId: 'parent',
      phase: 'start' as const,
      label: 'started',
      timestamp: '2026-10-11T00:00:00.000Z',
    };

    expect(reduceStep(state, { event: StepEvents.ON_SUBAGENT_UPDATE, data: update }, ctx)).toEqual([
      { type: 'subagent-index', conversationId: 'conv-1' },
    ]);

    const effects = syncStreamMessage(state, {
      ...user,
      messageId: 'resp-1',
      isCreatedByUser: false,
      content: [
        { type: ContentTypes.TEXT, text: 'x' },
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'call-sub', name: Constants.SUBAGENT, args: '{}', type: 'tool_call' },
        },
      ] as TMessage['content'],
    });

    expect(effects).toEqual([
      {
        type: 'subagent',
        invocationKey: subagentProgressKey('resp-1', 'call-sub', 1),
        events: [update],
      },
    ]);
    expect(state.pendingSubagents.size).toBe(0);
  });

  describe('a decision on a waiting tool call', () => {
    const request = { actionId: 'action', allowed_decisions: ['approve', 'reject'] as const };
    const call = (id: string, fields: object = {}) => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name: 'search', args: '{}', type: 'tool_call', ...fields },
    });
    const pause = (content: object[]) => {
      const state = createStreamState();
      const { ctx, read } = createContext();
      const reply = {
        ...user,
        messageId: 'resp-1',
        isCreatedByUser: false,
        content,
      } as unknown as TMessage;
      ctx.setMessages([user, reply]);
      syncStreamMessage(state, reply);
      return { state, ctx, reply: () => read()[read().length - 1]?.content };
    };

    it.each([
      ['a call of the reply', (own: object) => own],
      [
        'a call inside a subagent',
        (own: object) => call('parent', { name: Constants.SUBAGENT, subagent_content: [own] }),
      ],
    ])('stays when the reply streams on: %s', (_name, place) => {
      const { state, ctx, reply } = pause([place(call('one', { approval: request }))]);
      const decided = markApproval(ctx.getMessages() ?? [], 'action', [
        { tool_call_id: 'one', decision: 'reject', reason: 'Too broad' },
      ]);
      ctx.setMessages(decided ?? []);

      reduceStep(state, textStep('step-2', 1), ctx);
      reduceStep(state, text('step-2', 'Next'), ctx);
      flushResponses(state, ctx, ['resp-1'], []);

      expect(reply()).toEqual([
        place(call('one', { approval: { ...request, decision: 'reject', reason: 'Too broad' } })),
        expect.objectContaining({ text: 'Next' }),
      ]);
      expect(state.awaitingDecision.size).toBe(0);
    });

    it('leaves a call of a later request waiting', () => {
      const later = { ...request, actionId: 'later' };
      const { state, ctx, reply } = pause([
        call('one', { approval: { ...request, decision: 'approve' } }),
        call('two', { approval: later }),
      ]);
      reduceStep(state, textStep('step-2', 2), ctx);
      reduceStep(state, text('step-2', 'Next'), ctx);
      flushResponses(state, ctx, ['resp-1'], []);
      expect(reply()?.[1]).toEqual(call('two', { approval: later }));
      expect(state.awaitingDecision.size).toBe(1);
    });
  });

  it('forgets every step, response and buffer on reset', () => {
    const state = createStreamState();
    const { ctx } = createContext();
    reduceStep(state, text('s9', 'held'), ctx);
    reduceStep(state, textStep('s0', 0), ctx);

    resetStreamState(state);

    expect(state.steps.size + state.messages.size + state.pendingDeltas.size).toBe(0);
    expect(reduceStep(state, text('s0', 'late'), ctx)).toEqual([]);
    expect(state.pendingDeltas.get('s0')).toHaveLength(1);
  });
});
