import { StepTypes, ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type {
  Agents,
  TMessage,
  EventSubmission,
  SummaryContentPart,
  TMessageContentParts,
} from 'librechat-data-provider';
import {
  applyToolCallCompleted,
  calculateContentIndex,
  applyReasoningDelta,
  applySummarizeDelta,
  applyToolCallDelta,
  applyRunStepClosed,
  applyToolCallsStep,
  finalizeSummaries,
  applyMessageDelta,
  applySummaryStep,
  applyAgentUpdate,
  getEditPrefix,
  updateContent,
} from '../steps';
import { markAskUserQuestionAnswered } from '../ask';
import { applyPendingAction } from '../pending';

const RUN_ID = 'response-1';

const createResponse = (content: TMessageContentParts[] = []): TMessage =>
  ({
    messageId: RUN_ID,
    conversationId: 'convo-1',
    parentMessageId: 'user-1',
    isCreatedByUser: false,
    text: '',
    content,
  }) as TMessage;

const messageStep = (
  id: string,
  index: number,
  overrides: Partial<Agents.RunStep> = {},
): Agents.RunStep => ({
  id,
  index,
  runId: RUN_ID,
  type: StepTypes.MESSAGE_CREATION,
  stepDetails: { type: StepTypes.MESSAGE_CREATION, message_creation: { message_id: id } },
  ...overrides,
});

const toolStep = (
  id: string,
  index: number,
  toolCalls: Agents.ToolCall[],
  overrides: Partial<Agents.RunStep> = {},
): Agents.RunStep => ({
  id,
  index,
  runId: RUN_ID,
  type: StepTypes.TOOL_CALLS,
  stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: toolCalls as Agents.AgentToolCall[] },
  ...overrides,
});

const textDelta = (id: string, text: string): Agents.MessageDeltaEvent => ({
  id,
  delta: { content: [{ type: ContentTypes.TEXT, text }] },
});

const thinkDelta = (id: string, think: string): Agents.ReasoningDeltaEvent => ({
  id,
  delta: { content: [{ type: ContentTypes.THINK, think }] },
});

const argsDelta = (id: string, args: string): Agents.RunStepDeltaEvent => ({
  id,
  delta: { type: StepTypes.TOOL_CALLS, tool_calls: [{ args } as Agents.ToolCallChunk] },
});

const toolEnd = (id: string, toolCall: Partial<Agents.ToolCall>): Agents.ToolEndEvent => ({
  id,
  index: 0,
  tool_call: { type: ToolCallTypes.TOOL_CALL, ...toolCall } as Agents.ToolCall,
});

const typesOf = (message: TMessage) => (message.content ?? []).map((part) => part?.type);

const toolCallAt = (message: TMessage, index: number) =>
  (message.content?.[index] as Agents.ToolCallContent | undefined)?.tool_call;

/**
 * The invariant every reducer keeps: each step's part sits at `step.index + offset`, whatever
 * order the events arrived in.
 */
const expectStepPositions = (
  message: TMessage,
  steps: Array<[Agents.RunStep, ContentTypes]>,
  offset = 0,
) => {
  for (const [step, type] of steps) {
    expect(message.content?.[step.index + offset]?.type).toBe(type);
  }
};

const streamText = (message: TMessage, step: Agents.RunStep, chunks: string[], offset = 0) =>
  chunks.reduce(
    (current, chunk) => applyMessageDelta(current, step, textDelta(step.id, chunk), offset).message,
    message,
  );

describe('steps', () => {
  describe('OAuth auxiliary presentation', () => {
    const prompt = (id: string) =>
      toolStep(`step-${id}`, 0, [
        {
          id,
          name: `oauth_mcp_${id}`,
          args: '',
          type: ToolCallTypes.TOOL_CALL,
        },
      ]);
    const publish = (message: TMessage, step: Agents.RunStep, id: string) => {
      const opened = applyToolCallsStep(message, step, 0).message;
      return applyToolCallDelta(
        opened,
        step,
        {
          id: step.id,
          delta: {
            type: StepTypes.TOOL_CALLS,
            tool_calls: [{ id, args: '' } as Agents.ToolCallChunk],
            auth: `https://auth.example/${id}`,
            expires_at: Date.now() + 60_000,
          },
        },
        id,
        0,
      )!;
    };

    it('preserves existing text, reasoning and tool results when a synthetic index reuses zero', () => {
      let message = streamText(createResponse(), messageStep('text', 0), ['Before']);
      message = applyReasoningDelta(
        message,
        messageStep('reason', 1),
        thinkDelta('reason', 'Think'),
        0,
      ).message;
      const native = toolStep('native', 2, [
        { id: 'native-call', name: 'search', args: {}, type: ToolCallTypes.TOOL_CALL },
      ]);
      message = applyToolCallsStep(message, native, 0).message;
      message = applyToolCallCompleted(
        message,
        native,
        toolEnd('native', { id: 'native-call', name: 'search', output: 'saved' }),
        0,
      );
      const prefix = message.content;
      const result = publish(message, prompt('oauth:a'), 'oauth:a');
      expect(result.content?.slice(0, 3)).toEqual(prefix);
      expect(toolCallAt(result, 3)).toMatchObject({
        id: 'oauth:a',
        auth: 'https://auth.example/oauth:a',
      });
      expect(message.content).toEqual(prefix);
    });

    it('retains parallel active prompts through native progress and retires only the completed identity', () => {
      const first = prompt('oauth:a');
      const second = prompt('oauth:b');
      let message = publish(createResponse(), first, 'oauth:a');
      message = publish(message, second, 'oauth:b');
      message = streamText(message, messageStep('text', 0), ['Ready']);
      expect(message.content?.[0]).toEqual({ type: ContentTypes.TEXT, text: 'Ready' });
      expect(toolCallAt(message, 1)?.id).toBe('oauth:a');
      expect(toolCallAt(message, 2)?.id).toBe('oauth:b');
      message = applyToolCallCompleted(
        message,
        first,
        toolEnd(first.id, { id: 'oauth:a', name: 'oauth_mcp_oauth:a', output: 'ended' }),
        0,
      );
      expect(message.content).toHaveLength(2);
      expect(toolCallAt(message, 1)?.id).toBe('oauth:b');
      message = streamText(message, messageStep('next', 1), ['Next']);
      expect(message.content?.[1]).toEqual({ type: ContentTypes.TEXT, text: 'Next' });
      expect(toolCallAt(message, 2)?.id).toBe('oauth:b');
      expect(
        applyRunStepClosed(
          message,
          toolStep('missed-native', 2, []),
          {
            id: 'missed-native',
            index: 2,
            type: StepTypes.TOOL_CALLS,
            status: 'completed',
            created_at: 1,
            closed_at: 2,
          },
          0,
        ),
      ).toBeUndefined();
    });

    it('does not close a legacy native tool through an OAuth synthetic index', () => {
      const native = {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'native',
          name: 'search',
          args: '{}',
          output: 'saved',
          type: ToolCallTypes.TOOL_CALL,
        },
      } as TMessageContentParts;
      const step = prompt('oauth:a');
      const message = publish(createResponse([native]), step, 'oauth:a');
      const closed = applyRunStepClosed(
        message,
        step,
        {
          id: step.id,
          index: 0,
          type: StepTypes.TOOL_CALLS,
          status: 'completed',
          created_at: 1,
          closed_at: 2,
        },
        0,
      );
      expect(closed?.content).toEqual([native]);
      expect(message.content?.[0]).toEqual(native);
    });

    it('retains OAuth sign-in metadata across a nameless argument delta', () => {
      const step = prompt('oauth:a');
      const response = publish(
        createResponse([{ type: ContentTypes.TEXT, text: 'Parent' }]),
        step,
        'oauth:a',
      );
      const original = toolCallAt(response, 1);
      const updated = applyToolCallDelta(response, step, argsDelta(step.id, 'next'), 'oauth:a', 0);
      expect(updated?.content?.[0]).toEqual({ type: ContentTypes.TEXT, text: 'Parent' });
      expect(updated?.content?.[1]).toMatchObject({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'oauth:a',
          name: 'oauth_mcp_oauth:a',
          auth: original?.auth,
          expires_at: original?.expires_at,
        },
      });
    });

    it('keeps native sparse indices when migrating an interleaved legacy prompt', () => {
      const legacy = publish(createResponse(), prompt('oauth:a'), 'oauth:a');
      const content = [...(legacy.content ?? [])];
      content[2] = { type: ContentTypes.TEXT, text: 'Later' };
      const result = publish({ ...legacy, content }, prompt('oauth:b'), 'oauth:b');
      expect(result.content?.[0]).toBeUndefined();
      expect(result.content?.[1]).toBeUndefined();
      expect(result.content?.[2]).toEqual({ type: ContentTypes.TEXT, text: 'Later' });
      expect(toolCallAt(result, 3)?.id).toBe('oauth:a');
      expect(toolCallAt(result, 4)?.id).toBe('oauth:b');
    });
  });

  describe('text deltas', () => {
    it('appends a recorded sequence of chunks into the step slot', () => {
      const step = messageStep('step-text', 0);
      const result = streamText(createResponse(), step, ['Hel', 'lo', ', world']);

      expect(result.content).toEqual([{ type: ContentTypes.TEXT, text: 'Hello, world' }]);
      expectStepPositions(result, [[step, ContentTypes.TEXT]]);
    });

    it('applies every part of a multi-part delta in order', () => {
      const step = messageStep('step-text', 0);
      const result = applyMessageDelta(
        createResponse(),
        step,
        {
          id: step.id,
          delta: {
            content: [
              { type: ContentTypes.TEXT, text: 'a' },
              null as unknown as Agents.MessageContentComplex,
              { type: ContentTypes.TEXT, text: 'b' },
            ],
          },
        },
        0,
      );

      expect(result.updated).toBe(true);
      expect(result.message.content).toEqual([{ type: ContentTypes.TEXT, text: 'ab' }]);
    });

    it('reports no update and returns the same message for an empty delta', () => {
      const response = createResponse();
      const result = applyMessageDelta(
        response,
        messageStep('step-text', 0),
        { id: 'step-text', delta: {} },
        0,
      );

      expect(result).toEqual({ message: response, updated: false, foldedEditPrefix: false });
      expect(result.message).toBe(response);
    });

    it('stamps the step phase on text parts', () => {
      const step = messageStep('step-final', 0, {
        stepDetails: {
          type: StepTypes.MESSAGE_CREATION,
          message_creation: { message_id: 'm', phase: 'final_answer' },
        },
      });
      const result = streamText(createResponse(), step, ['done']);

      expect(result.content?.[0]).toEqual({
        type: ContentTypes.TEXT,
        text: 'done',
        phase: 'final_answer',
      });
    });

    it('streams into a message step that carries no message_creation details', () => {
      const step = messageStep('step-bare', 0, {
        stepDetails: { type: StepTypes.MESSAGE_CREATION } as Agents.StepDetails,
      });
      const result = streamText(createResponse(), step, ['still streams']);

      expect(result.content).toEqual([{ type: ContentTypes.TEXT, text: 'still streams' }]);
    });

    it('keeps slots in place when a later step streams before an earlier one', () => {
      const first = messageStep('step-a', 0);
      const second = messageStep('step-b', 2);
      let result = streamText(createResponse(), second, ['second']);
      expect(result.content?.[0]).toBeUndefined();
      expect(result.content?.[1]).toBeUndefined();

      result = streamText(result, first, ['first']);

      expectStepPositions(result, [
        [first, ContentTypes.TEXT],
        [second, ContentTypes.TEXT],
      ]);
      expect(result.content?.[1]).toBeUndefined();
      expect(result.content).toHaveLength(3);
    });

    it('does not dedupe a redelivered chunk; the transport owns delivery', () => {
      const step = messageStep('step-text', 0);
      const result = streamText(createResponse(), step, ['once', 'once']);

      expect(result.content).toEqual([{ type: ContentTypes.TEXT, text: 'onceonce' }]);
    });

    it('never overwrites a slot holding a different part type', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const opened = createResponse([
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'call-1', name: 'search', args: '', type: 'tool_call' },
        } as TMessageContentParts,
      ]);

      const result = streamText(opened, messageStep('step-text', 0), ['collide']);

      expect(result).toBe(opened);
      expect(typesOf(result)).toEqual([ContentTypes.TOOL_CALL]);
      expect(warn).toHaveBeenCalledWith('Content type mismatch', expect.any(Object));
      warn.mockRestore();
    });

    it('propagates agent and group metadata without mutating the previous part', () => {
      const step = messageStep('step-text', 0, { agentId: 'agent-a', groupId: 2 });
      const before = streamText(createResponse(), messageStep('step-text', 0), ['a']);
      const previousPart = before.content?.[0];

      const result = streamText(before, step, ['b']);

      expect(result.content?.[0]).toMatchObject({ text: 'ab', agentId: 'agent-a', groupId: 2 });
      expect(previousPart).toEqual({ type: ContentTypes.TEXT, text: 'a' });
    });
  });

  describe('reasoning deltas', () => {
    it('streams reasoning then text into consecutive slots', () => {
      const think = messageStep('step-think', 0);
      const text = messageStep('step-text', 1);
      let result = createResponse();
      for (const chunk of ['Let me ', 'think']) {
        result = applyReasoningDelta(result, think, thinkDelta(think.id, chunk), 0).message;
      }
      result = streamText(result, text, ['Answer']);

      expect(result.content?.[0]).toMatchObject({
        type: ContentTypes.THINK,
        think: 'Let me think',
        reasoning_label_step_id: think.id,
      });
      expectStepPositions(result, [
        [think, ContentTypes.THINK],
        [text, ContentTypes.TEXT],
      ]);
    });

    it('resets the label domain when a different step reuses a THINK slot', () => {
      const labelled = createResponse([
        {
          type: ContentTypes.THINK,
          think: 'old',
          reasoning_label: 'Planning',
          reasoning_label_revision: 3,
          reasoning_label_step_id: 'step-old',
        } as TMessageContentParts,
      ]);

      const result = applyReasoningDelta(
        labelled,
        messageStep('step-new', 0),
        thinkDelta('step-new', ' more'),
        0,
      ).message;

      expect(result.content?.[0]).toStrictEqual({
        type: ContentTypes.THINK,
        think: 'old more',
        reasoning_label_step_id: 'step-new',
      });
    });

    it('stamps a THINK slot streamed on the message channel once it exists', () => {
      const step = messageStep('step-think', 0);
      const delta = (think: string): Agents.MessageDeltaEvent => ({
        id: step.id,
        delta: { content: [{ type: ContentTypes.THINK, think }] },
      });
      const first = applyMessageDelta(createResponse(), step, delta('h'), 0).message;
      const second = applyMessageDelta(first, step, delta('m'), 0).message;

      expect(first.content?.[0]).toEqual({ type: ContentTypes.THINK, think: 'h' });
      expect(second.content?.[0]).toEqual({
        type: ContentTypes.THINK,
        think: 'hm',
        reasoning_label_step_id: step.id,
      });
    });
  });

  describe('edit prefix', () => {
    const prefix = [
      { type: ContentTypes.TEXT, text: 'kept' },
      { type: ContentTypes.TEXT, text: 'kept tail' },
    ] as TMessageContentParts[];
    const submission = (overrides: Partial<EventSubmission> = {}) =>
      ({
        editedContent: { index: 1, text: 'kept tail', type: ContentTypes.TEXT },
        editPrefixLength: 2,
        initialResponse: createResponse(prefix),
        ...overrides,
      }) as EventSubmission;

    it('offsets by the captured prefix length, not the live content length', () => {
      expect(getEditPrefix(submission()).editPrefixOffset).toBe(2);
      expect(
        getEditPrefix(
          submission({ editPrefixLength: undefined, initialResponse: createResponse() }),
        ).editPrefixOffset,
      ).toBe(0);
    });

    it('drops the offset once a resume sync cleared the prefix', () => {
      expect(getEditPrefix(submission({ editPrefixCleared: true }))).toEqual({
        initialContent: [],
        editPrefixOffset: 0,
      });
      expect(getEditPrefix({ initialResponse: createResponse() } as EventSubmission)).toEqual({
        initialContent: [],
        editPrefixOffset: 0,
      });
    });

    it('folds the first continued text into the last prefix part and reports it', () => {
      const step = messageStep('step-text', 0);
      const result = applyMessageDelta(createResponse(prefix), step, textDelta(step.id, '!'), 2);

      expect(result.foldedEditPrefix).toBe(true);
      expect(result.message.content).toEqual([
        { type: ContentTypes.TEXT, text: 'kept' },
        { type: ContentTypes.TEXT, text: 'kept tail!' },
      ]);
    });

    it('does not fold across a phase boundary', () => {
      expect(calculateContentIndex(0, 2, ContentTypes.TEXT, prefix, 'final_answer')).toBe(2);
      expect(calculateContentIndex(0, 2, ContentTypes.TEXT, prefix)).toBe(1);
      expect(calculateContentIndex(0, 2, ContentTypes.TOOL_CALL, prefix)).toBe(2);
    });

    it('places later steps after the prefix', () => {
      const think = messageStep('step-think', 1);
      const result = applyReasoningDelta(
        createResponse(prefix),
        think,
        thinkDelta(think.id, 'next'),
        2,
      ).message;

      expect(typesOf(result)).toEqual([
        ContentTypes.TEXT,
        ContentTypes.TEXT,
        undefined,
        ContentTypes.THINK,
      ]);
      expectStepPositions(result, [[think, ContentTypes.THINK]], 2);
    });
  });

  describe('tool calls', () => {
    const search = toolStep('step-tool', 1, [{ id: 'call-1', name: 'search', args: '' }]);

    const runToolCall = (response: TMessage) => {
      const opened = applyToolCallsStep(response, search, 0);
      let message = opened.message;
      for (const chunk of ['{"q":', '"cats"}']) {
        message = applyToolCallDelta(
          message,
          search,
          argsDelta(search.id, chunk),
          opened.toolCallId ?? '',
          0,
        ) as TMessage;
      }
      return {
        toolCallId: opened.toolCallId,
        message: applyToolCallCompleted(
          message,
          search,
          toolEnd(search.id, { id: 'call-1', name: 'search', args: '{"q":"cats"}', output: '3' }),
          0,
        ),
      };
    };

    it('opens, streams args into, and completes the step part', () => {
      const text = messageStep('step-text', 0);
      const { message, toolCallId } = runToolCall(streamText(createResponse(), text, ['Hi']));

      expect(toolCallId).toBe('call-1');
      expect(toolCallAt(message, 1)).toMatchObject({
        id: 'call-1',
        name: 'search',
        args: '{"q":"cats"}',
        output: '3',
        progress: 1,
        stepId: search.id,
      });
      expectStepPositions(message, [
        [text, ContentTypes.TEXT],
        [search, ContentTypes.TOOL_CALL],
      ]);
    });

    it('shows an MCP form on the running call until a later delta or the result retires it', () => {
      const elicitation: Agents.MCPElicitation = {
        id: 'form-1',
        serverName: 'gmail',
        message: 'Allow?',
        requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      };
      const opened = applyToolCallsStep(createResponse(), search, 0).message;
      const streamed = applyToolCallDelta(
        opened,
        search,
        argsDelta(search.id, '{"q":"cats"}'),
        'call-1',
        0,
      ) as TMessage;
      const asked = applyToolCallDelta(
        streamed,
        search,
        { id: search.id, delta: { ...argsDelta(search.id, '').delta, elicitation } },
        'call-1',
        0,
      ) as TMessage;
      expect(toolCallAt(asked, 1)).toMatchObject({ args: '{"q":"cats"}', elicitation });

      const kept = applyToolCallDelta(
        applyToolCallsStep(asked, search, 0).message,
        search,
        argsDelta(search.id, ''),
        'call-1',
        0,
      ) as TMessage;
      expect(toolCallAt(kept, 1)).toMatchObject({ args: '{"q":"cats"}', elicitation });

      const retire = {
        id: search.id,
        delta: { ...argsDelta(search.id, '').delta, elicitation: null },
      };
      const retired = applyToolCallDelta(asked, search, retire, 'call-1', 0);
      expect(toolCallAt(retired as TMessage, 1)?.elicitation).toBeUndefined();

      const completed = applyToolCallCompleted(
        asked,
        search,
        toolEnd(search.id, { id: 'call-1', name: 'search', args: '{"q":"cats"}', output: '3' }),
        0,
      );
      expect(toolCallAt(completed, 1)?.elicitation).toBeUndefined();

      const late = applyToolCallDelta(completed, search, retire, 'call-1', 0) as TMessage;
      expect(toolCallAt(late, 1)).toMatchObject({ output: '3', progress: 1 });
    });

    it('is idempotent when the completion is delivered twice', () => {
      const { message } = runToolCall(createResponse());
      const completedTwice = applyToolCallCompleted(
        message,
        search,
        toolEnd(search.id, { id: 'call-1', name: 'search', args: '{"q":"cats"}', output: '3' }),
        0,
      );

      expect(completedTwice.content).toEqual(message.content);
    });

    it('keeps streamed args when an open step is announced again', () => {
      const opened = applyToolCallsStep(createResponse(), search, 0).message;
      const streamed = applyToolCallDelta(
        opened,
        search,
        argsDelta(search.id, '{"q":'),
        'call-1',
        0,
      ) as TMessage;

      const reannounced = applyToolCallsStep(streamed, search, 0).message;

      expect(reannounced.content).toEqual(streamed.content);
    });

    it('keeps a completed call intact when its step is announced again', () => {
      const { message } = runToolCall(createResponse());
      const closed = applyRunStepClosed(
        message,
        search,
        {
          id: search.id,
          index: 1,
          type: StepTypes.TOOL_CALLS,
          status: 'completed',
          created_at: 1_000,
          closed_at: 1_250,
        },
        0,
      ) as TMessage;

      const replayed = applyToolCallsStep(closed, search, 0);

      expect(replayed.toolCallId).toBe('call-1');
      expect(replayed.message.content).toEqual(closed.content);
    });

    it('retains existing timing metadata when a delta and closure omit new timing', () => {
      const stamps = { toolPreparationStartedAt: 1_000, toolDispatchedAt: 1_100 };
      const opened = applyToolCallsStep(createResponse(), search, 0, () => stamps).message;
      const streamed = applyToolCallDelta(
        opened,
        search,
        argsDelta(search.id, '{}'),
        'call-1',
        0,
      ) as TMessage;
      const closed = applyRunStepClosed(
        streamed,
        search,
        {
          id: search.id,
          index: 1,
          type: StepTypes.TOOL_CALLS,
          status: 'completed',
          created_at: 1_000,
          closed_at: 1_250,
        },
        0,
      );
      expect(closed?.content?.[1]).toMatchObject({
        tool_call: {
          ...stamps,
          args: '{}',
          runStepStatus: 'completed',
          runStepDurationMs: 250,
          runStepClosedAt: 1_250,
        },
      });
      expect(closed?.content?.[1]).not.toHaveProperty('tool_call.toolPreparationDurationMs');
      expect(closed?.content?.[1]).not.toHaveProperty('tool_call.toolExecutionDurationMs');
    });

    it('preserves tool timing through completion and settled-step replay', () => {
      const getTiming = () => ({ toolPreparationStartedAt: 1_000, toolDispatchedAt: 1_100 });
      const opened = applyToolCallsStep(createResponse(), search, 0, getTiming).message;
      const streamed = applyToolCallDelta(
        opened,
        search,
        argsDelta(search.id, '{}'),
        'call-1',
        0,
        getTiming,
      ) as TMessage;
      const completed = applyToolCallCompleted(
        streamed,
        search,
        toolEnd(search.id, { id: 'call-1', name: 'search', output: 'done' }),
        0,
      );
      const closed = applyRunStepClosed(
        completed,
        search,
        {
          id: search.id,
          index: 1,
          type: StepTypes.TOOL_CALLS,
          status: 'completed',
          created_at: 1_000,
          closed_at: 1_250,
        },
        0,
        { toolPreparationDurationMs: 100, toolExecutionDurationMs: 150 },
      ) as TMessage;
      expect(closed.content?.[1]).toMatchObject({
        tool_call: {
          args: '{}',
          output: 'done',
          progress: 1,
          toolPreparationStartedAt: 1_000,
          toolDispatchedAt: 1_100,
          toolPreparationDurationMs: 100,
          toolExecutionDurationMs: 150,
          runStepDurationMs: 250,
        },
      });
      expect(applyToolCallsStep(closed, search, 0, getTiming).message.content).toEqual(
        closed.content,
      );
    });

    it('keeps the tool a dispatcher call ran', () => {
      const opened = applyToolCallsStep(createResponse(), search, 0).message;
      const dispatched = { name: 'search', args: '{"q":"cats"}' };
      const completed = applyToolCallCompleted(
        opened,
        search,
        toolEnd(search.id, {
          id: 'call-1',
          name: 'call_tool',
          args: '{"name":"search","arguments":"{\\"q\\":\\"cats\\"}"}',
          output: '3',
          dispatched,
        }),
        0,
      );

      expect(toolCallAt(completed, 1)).toMatchObject({ name: 'call_tool', dispatched });
    });

    it('keeps streamed args when the completion omits them', () => {
      const opened = applyToolCallsStep(createResponse(), search, 0).message;
      const streamed = applyToolCallDelta(opened, search, argsDelta(search.id, '{}'), 'call-1', 0);
      const completed = applyToolCallCompleted(
        streamed as TMessage,
        search,
        toolEnd(search.id, { id: 'call-1', name: 'search', output: 'ok' }),
        0,
      );

      expect(toolCallAt(completed, 1)).toMatchObject({ args: '{}', output: 'ok' });
    });

    it('writes a completion into its step slot when the opening part is missing', () => {
      const completed = applyToolCallCompleted(
        createResponse(),
        search,
        toolEnd(search.id, { id: 'call-1', name: 'search', args: { q: 'cats' }, output: '3' }),
        0,
      );

      expect(completed.content?.[0]).toBeUndefined();
      expect(toolCallAt(completed, 1)).toMatchObject({ id: 'call-1', progress: 1 });
    });

    it('attaches OAuth prompts carried on an args delta', () => {
      const opened = applyToolCallsStep(createResponse(), search, 0).message;
      const result = applyToolCallDelta(
        opened,
        search,
        {
          id: search.id,
          delta: {
            type: StepTypes.TOOL_CALLS,
            tool_calls: [{ args: '' } as Agents.ToolCallChunk],
            auth: 'https://auth.example.com',
            expires_at: 123,
          },
        },
        'call-1',
        0,
      );

      expect(toolCallAt(result as TMessage, 1)).toMatchObject({
        auth: 'https://auth.example.com',
        expires_at: 123,
      });
    });

    it('ignores deltas that are not tool-call deltas', () => {
      expect(
        applyToolCallDelta(
          createResponse(),
          search,
          { id: search.id, delta: { type: StepTypes.MESSAGE_CREATION } },
          'call-1',
          0,
        ),
      ).toBeUndefined();
    });

    it.each(['oauth-first', 'question-first'])(
      'streams after an answered question beside OAuth (%s)',
      (order) => {
        const ask = toolStep('ask', 0, [{ id: 'ask-call', name: 'ask_user_question', args: '' }]);
        const oauth = toolStep('oauth-one', 0, [{ id: 'flow-1', name: 'oauth_mcp_one', args: '' }]);
        const pending: Agents.PendingAction = {
          actionId: `question-with-oauth-${order}`,
          streamId: 'stream',
          createdAt: 0,
          payload: { type: 'ask_user_question', question: { question: 'Which environment?' } },
        };
        let response = applyToolCallsStep(createResponse(), ask, 0).message;
        const addOAuth = () => {
          response = applyToolCallsStep(response, oauth, 0).message;
          response = applyToolCallDelta(
            response,
            oauth,
            {
              id: oauth.id,
              delta: {
                type: StepTypes.TOOL_CALLS,
                tool_calls: [{ id: 'flow-1', name: 'oauth_mcp_one', args: '' }],
                auth: 'https://one.example/authorize',
              },
            },
            'flow-1',
            0,
          ) as TMessage;
        };
        if (order === 'oauth-first') addOAuth();
        response = applyPendingAction(response, pending);
        response = applyPendingAction(response, pending);
        if (order === 'question-first') addOAuth();
        expect(response.content).toHaveLength(3);
        markAskUserQuestionAnswered(pending.actionId);
        response = applyToolCallCompleted(
          response,
          ask,
          toolEnd(ask.id, { id: 'ask-call', name: 'ask_user_question', output: 'staging' }),
          0,
        );
        response = streamText(response, messageStep('resumed', 1), ['Resumed ', 'answer']);
        expect(response.content).toMatchObject([
          { type: ContentTypes.TOOL_CALL, tool_call: { id: 'ask-call', output: 'staging' } },
          { type: ContentTypes.TEXT, text: 'Resumed answer' },
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: { id: 'flow-1', auth: 'https://one.example/authorize' },
          },
        ]);
      },
    );

    it('keeps OAuth prompts separate from reasoning and sibling tool output', () => {
      const thinking = { type: ContentTypes.THINK, think: 'Delegating' } as const;
      const parent = {
        type: ContentTypes.TOOL_CALL,
        tool_call: { id: 'child', name: 'subagent', args: '' },
      } as TMessageContentParts;
      let response = createResponse([thinking, parent]);
      const prompt = (server: string, id: string) => {
        const step = toolStep(`oauth-${server}`, 0, [
          { id, name: `oauth_mcp_${server}`, args: '', type: ToolCallTypes.TOOL_CALL },
        ]);
        response = applyToolCallsStep(response, step, 0).message;
        response = applyToolCallDelta(
          response,
          step,
          {
            id: step.id,
            delta: {
              type: StepTypes.TOOL_CALLS,
              tool_calls: [{ id, name: `oauth_mcp_${server}`, args: '' }],
              auth: `https://${server}.example/authorize`,
            },
          },
          id,
          0,
        ) as TMessage;
        return step;
      };
      const first = prompt('one', 'flow-1');
      prompt('two', 'flow-2');
      response = streamText(response, messageStep('sibling', 2), ['Sibling finished']);
      expect(response.content?.slice(0, 3)).toEqual([
        thinking,
        parent,
        { type: ContentTypes.TEXT, text: 'Sibling finished' },
      ]);
      expect(
        response.content?.slice(3).map((part) => (part as Agents.ToolCallContent).tool_call?.auth),
      ).toEqual(['https://one.example/authorize', 'https://two.example/authorize']);
      response = applyToolCallCompleted(
        response,
        first,
        toolEnd(first.id, {
          id: 'flow-1',
          name: 'oauth_mcp_one',
          output: 'OAuth authentication completed',
        }),
        0,
      );
      expect(response.content).toHaveLength(4);
      expect(toolCallAt(response, 3)).toMatchObject({
        id: 'flow-2',
        auth: 'https://two.example/authorize',
      });
    });

    it('deduplicates replayed prompts and ignores completion of an older flow', () => {
      let response = createResponse([{ type: ContentTypes.TEXT, text: 'Existing answer' }]);
      const oldStep = toolStep('oauth-one', 0, [
        { id: 'flow-old', name: 'oauth_mcp_one', args: '' },
      ]);
      response = applyToolCallsStep(response, oldStep, 0).message;
      const step = toolStep('oauth-one', 0, [
        { id: 'flow-new', name: 'oauth_mcp_one', args: '', type: ToolCallTypes.TOOL_CALL },
      ]);
      for (let i = 0; i < 2; i++) {
        response = applyToolCallsStep(response, step, 0).message;
        response = applyToolCallDelta(
          response,
          step,
          {
            id: step.id,
            delta: {
              type: StepTypes.TOOL_CALLS,
              tool_calls: [{ id: 'flow-new', name: 'oauth_mcp_one', args: '' }],
              auth: 'https://one.example/authorize',
            },
          },
          'flow-new',
          0,
        ) as TMessage;
      }
      response = applyToolCallCompleted(
        response,
        step,
        toolEnd(step.id, { id: 'flow-old', name: 'oauth_mcp_one', output: 'completed' }),
        0,
      );
      expect(response.content).toHaveLength(2);
      expect(toolCallAt(response, 1)).toMatchObject({
        id: 'flow-new',
        auth: 'https://one.example/authorize',
      });
    });

    it.each(['failed', 'cancelled'] as const)(
      'removes only the OAuth prompt on %s close',
      (status) => {
        const parent = {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'parent', name: 'subagent', args: '' },
        } as TMessageContentParts;
        const first = toolStep('oauth-one', 0, [{ id: 'flow-1', name: 'oauth_mcp_one', args: '' }]);
        const second = toolStep('oauth-two', 0, [
          { id: 'flow-2', name: 'oauth_mcp_two', args: '' },
        ]);
        let response = applyToolCallsStep(createResponse([parent]), first, 0).message;
        response = applyToolCallsStep(response, second, 0).message;
        const closed = {
          id: first.id,
          index: 0,
          type: StepTypes.TOOL_CALLS,
          status,
          created_at: 1000,
          closed_at: 1250,
        };
        const result = applyRunStepClosed(response, first, closed, 0) as TMessage;
        expect(result.content?.[0]).toEqual(parent);
        expect(result.content).toHaveLength(2);
        expect(toolCallAt(result, 1)?.id).toBe('flow-2');
        expect(applyRunStepClosed(result, first, closed, 0)).toBeUndefined();
      },
    );

    it('displaces a pending OAuth prompt when real content lands in its slot', () => {
      const oauth = createResponse([
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'oauth', name: 'oauth_mcp_github', args: '', type: 'tool_call' },
        } as TMessageContentParts,
      ]);

      const result = streamText(oauth, messageStep('step-text', 0), ['resumed']);

      expect(result.content).toEqual([{ type: ContentTypes.TEXT, text: 'resumed' }]);
    });

    it('stamps the terminal status on close, and only on tool calls', () => {
      const { message } = runToolCall(createResponse());
      const closed: Agents.RunStepClosedEvent = {
        id: search.id,
        index: 1,
        type: StepTypes.TOOL_CALLS,
        status: 'cancelled',
        created_at: 1_000,
        closed_at: 1_250,
      };

      const result = applyRunStepClosed(message, search, closed, 0);
      const closedTwice = applyRunStepClosed(result as TMessage, search, closed, 0);

      expect(toolCallAt(result as TMessage, 1)).toMatchObject({
        runStepStatus: 'cancelled',
        runStepDurationMs: 250,
      });
      expect(closedTwice?.content).toEqual(result?.content);
      expect(applyRunStepClosed(createResponse(), search, closed, 0)).toBeUndefined();
      expect(
        applyRunStepClosed(
          streamText(createResponse(), messageStep('step-text', 1), ['t']),
          search,
          closed,
          0,
        ),
      ).toBeUndefined();
    });

    it('keeps the matching approval decision through tool completion', () => {
      const approval = { actionId: 'action', decision: 'reject' as const, allowed_decisions: [] };
      const message = createResponse([
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'call', name: 'search', type: ToolCallTypes.TOOL_CALL, approval },
        },
      ]);
      const step = toolStep('step', 0, [{ id: 'call', name: 'search', args: '' }]);
      const completed = applyToolCallCompleted(
        message,
        step,
        toolEnd('step', {
          id: 'call',
          name: 'search',
          output: 'Blocked',
        }),
        0,
      );
      expect(toolCallAt(completed, 0)).toMatchObject({ approval, output: 'Blocked' });
    });

    it('records the last non-empty tool call id announced by a step', () => {
      const parallel = toolStep('step-many', 0, [
        { id: 'call-a', name: 'a', args: '' },
        { id: '', name: 'b', args: '' },
      ]);

      expect(applyToolCallsStep(createResponse(), parallel, 0).toolCallId).toBe('call-a');
      expect(
        applyToolCallsStep(createResponse(), messageStep('step-text', 0), 0).toolCallId,
      ).toBeUndefined();
    });
  });

  describe('image parts', () => {
    it('holds an image slot without letting text overwrite it', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const image = createResponse([
        { type: ContentTypes.IMAGE_URL, image_url: { url: 'https://x/y.png' } },
      ] as TMessageContentParts[]);

      const result = updateContent(image, 0, {
        type: ContentTypes.IMAGE_URL,
        image_url: 'https://x/y.png',
      } as Agents.MessageContentComplex);
      const collided = streamText(result, messageStep('step-text', 0), ['no']);

      expect(result.content?.[0]).toEqual(image.content?.[0]);
      expect(collided).toBe(result);
      warn.mockRestore();
    });

    it('writes the URL of the first streamed image part into a new slot', () => {
      const result = updateContent(createResponse(), 0, {
        type: ContentTypes.IMAGE_URL,
        image_url: 'https://x/first.png',
      } as Agents.MessageContentComplex);
      const repeated = updateContent(result, 0, {
        type: ContentTypes.IMAGE_URL,
        image_url: 'https://x/other.png',
      } as Agents.MessageContentComplex);

      expect(result.content?.[0]).toEqual({
        type: ContentTypes.IMAGE_URL,
        image_url: 'https://x/first.png',
      });
      expect(repeated.content).toEqual(result.content);
    });
  });

  describe('agent updates', () => {
    it('writes the handoff marker at its index with default group metadata', () => {
      const event: Agents.AgentUpdate = {
        type: ContentTypes.AGENT_UPDATE,
        agent_update: { index: 1, runId: RUN_ID, agentId: 'agent-b' },
      };

      const result = applyAgentUpdate(createResponse(), event, 0);

      expect(result.content?.[1]).toEqual({
        type: ContentTypes.AGENT_UPDATE,
        agent_update: event.agent_update,
        agentId: 'agent-b',
        groupId: 1,
      });
      expect(applyAgentUpdate(result, event, 0).content).toEqual(result.content);
    });
  });

  describe('summaries', () => {
    const summarize = messageStep('step-summary', 1, {
      summary: {
        type: ContentTypes.SUMMARY,
        content: [],
        model: 'model-a',
        provider: 'provider-a',
      } as SummaryContentPart,
    });
    const summaryDelta = (text: string): Agents.SummarizeDeltaEvent => ({
      id: summarize.id,
      delta: {
        summary: {
          type: ContentTypes.SUMMARY,
          content: [{ type: ContentTypes.TEXT, text }],
        } as SummaryContentPart,
      },
    });

    const streamSummary = () => {
      let message = applySummaryStep(createResponse(), summarize, 0);
      for (const chunk of ['Earlier, ', 'we talked.']) {
        message = applySummarizeDelta(message, summarize, summaryDelta(chunk), 0);
      }
      return message;
    };

    it('opens, streams, and settles a summary in its step slot', () => {
      const streamed = streamSummary();
      expect(streamed.content?.[1]).toMatchObject({
        type: ContentTypes.SUMMARY,
        summarizing: true,
        content: [
          { type: ContentTypes.TEXT, text: 'Earlier, ' },
          { type: ContentTypes.TEXT, text: 'we talked.' },
        ],
      });

      const settled = finalizeSummaries(
        streamed,
        {
          id: summarize.id,
          agentId: 'a',
          summary: { type: ContentTypes.SUMMARY, content: [] } as SummaryContentPart,
        },
        1,
      );

      expect(settled?.content?.[1]).toMatchObject({ summarizing: false });
      expectStepPositions(settled as TMessage, [[summarize, ContentTypes.SUMMARY]]);
      expect(
        finalizeSummaries(settled as TMessage, { id: summarize.id, agentId: 'a' }, 1),
      ).toBeUndefined();
    });

    it('replaces what an abandoned attempt streamed when a delta is marked reset', () => {
      const text = (message: TMessage) =>
        ((message.content?.[1] as SummaryContentPart).content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('');
      const abandoned = streamSummary();
      expect(text(abandoned)).toBe('Earlier, we talked.');

      let retried = applySummarizeDelta(
        abandoned,
        summarize,
        { ...summaryDelta('Second '), reset: true },
        0,
      );
      retried = applySummarizeDelta(retried, summarize, summaryDelta('attempt.'), 0);
      expect(text(retried)).toBe('Second attempt.');
      expect(retried.content?.[1]).toMatchObject({ summarizing: true });
      expectStepPositions(retried, [[summarize, ContentTypes.SUMMARY]]);

      const withdrawn = applySummarizeDelta(
        retried,
        summarize,
        {
          id: summarize.id,
          reset: true,
          delta: { summary: { type: ContentTypes.SUMMARY, content: [] } as SummaryContentPart },
        },
        0,
      );
      expect(text(withdrawn)).toBe('');
      expect(withdrawn.content?.[1]).toMatchObject({
        type: ContentTypes.SUMMARY,
        summarizing: true,
      });
    });

    it('carries agent and group metadata onto the finalized summary', () => {
      const parallel = messageStep('step-summary-p', 1, {
        agentId: 'agent-b',
        groupId: 2,
        summary: summarize.summary,
      });
      const opened = applySummaryStep(createResponse(), parallel, 0);

      const settled = finalizeSummaries(
        opened,
        {
          id: parallel.id,
          agentId: 'agent-b',
          summary: {
            type: ContentTypes.SUMMARY,
            content: [{ type: ContentTypes.TEXT, text: 'done' }],
          } as SummaryContentPart,
        },
        1,
      ) as TMessage;
      const reattributed = finalizeSummaries(
        applySummaryStep(createResponse(), parallel, 0),
        {
          id: parallel.id,
          agentId: 'agent-b',
          summary: { type: ContentTypes.SUMMARY, content: [], agentId: 'agent-c', groupId: 3 },
        } as Agents.SummarizeCompleteEvent,
        1,
      ) as TMessage;

      expect(settled.content?.[1]).toMatchObject({
        summarizing: false,
        agentId: 'agent-b',
        groupId: 2,
        content: [{ type: ContentTypes.TEXT, text: 'done' }],
      });
      expect(reattributed.content?.[1]).toMatchObject({ agentId: 'agent-c', groupId: 3 });
    });

    it('keeps a failed round in its slot instead of splicing it out', () => {
      const text = messageStep('step-text', 2);
      const streamed = streamText(streamSummary(), text, ['after']);

      const failed = finalizeSummaries(
        streamed,
        { id: summarize.id, agentId: 'a', error: 'boom' },
        1,
      ) as TMessage;

      expect(failed.content?.[1]).toMatchObject({ summarizing: false, failed: true });
      expectStepPositions(failed, [
        [summarize, ContentTypes.SUMMARY],
        [text, ContentTypes.TEXT],
      ]);
    });

    it('finalizes only the owning slot when the step is known', () => {
      const newer = messageStep('step-summary-2', 3, { summary: summarize.summary });
      const both = applySummaryStep(streamSummary(), newer, 0);

      const scoped = finalizeSummaries(both, { id: summarize.id, agentId: 'a' }, 1) as TMessage;
      const global = finalizeSummaries(both, { id: 'unknown', agentId: 'a' }, -1) as TMessage;

      expect(scoped.content?.[1]).toMatchObject({ summarizing: false });
      expect(scoped.content?.[3]).toMatchObject({ summarizing: true });
      expect(global.content?.[3]).toMatchObject({ summarizing: false });
    });
  });
});
