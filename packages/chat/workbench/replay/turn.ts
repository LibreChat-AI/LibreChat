import { ContentTypes, StepEvents, StepTypes, ToolCallTypes } from 'librechat-data-provider';
import type { Agents, ChatFrame, StoredContentPart, TMessage } from 'librechat-data-provider';

/** One frame of a recorded turn, and how long the recording waited before it. */
export type Beat = { wait: number; frame: ChatFrame };

/** Words are written this many at a time, about what one model token carries on the wire. */
const WORDS = 2;
const TOKEN_MS = 45;
const TOOL_MS = 900;

function tokens(value: string): string[] {
  const words = value.match(/\s*\S+|\s+$/g) ?? [];
  const chunks: string[] = [];
  for (let at = 0; at < words.length; at += WORDS) {
    chunks.push(words.slice(at, at + WORDS).join(''));
  }
  return chunks;
}

const plain = (value: string | { value: string } | undefined): string =>
  typeof value === 'object' ? value.value : (value ?? '');

const messageStep = (id: string, runId: string, index: number): ChatFrame => ({
  event: StepEvents.ON_RUN_STEP,
  data: {
    id,
    runId,
    index,
    type: StepTypes.MESSAGE_CREATION,
    stepDetails: {
      type: StepTypes.MESSAGE_CREATION,
      message_creation: { message_id: id },
    },
    usage: null,
  },
});

/** The frames a server writes while it produces one content part. */
function recordPart(part: StoredContentPart, runId: string, index: number): Beat[] {
  const id = `${runId}-step-${index}`;
  if (part.type === ContentTypes.TEXT) {
    return [
      { wait: TOKEN_MS, frame: messageStep(id, runId, index) },
      ...tokens(plain(part.text)).map((chunk) => ({
        wait: TOKEN_MS,
        frame: {
          event: StepEvents.ON_MESSAGE_DELTA as const,
          data: { id, delta: { content: [{ type: ContentTypes.TEXT, text: chunk }] } },
        },
      })),
    ];
  }
  if (part.type === ContentTypes.THINK) {
    return [
      { wait: TOKEN_MS, frame: messageStep(id, runId, index) },
      ...tokens(plain(part.think)).map((chunk) => ({
        wait: TOKEN_MS,
        frame: {
          event: StepEvents.ON_REASONING_DELTA as const,
          data: { id, delta: { content: [{ type: ContentTypes.THINK, think: chunk }] } },
        },
      })),
    ];
  }
  if (part.type !== ContentTypes.TOOL_CALL || !('args' in part.tool_call)) {
    throw new Error(`The replay cannot record a ${part.type} part`);
  }
  const { id: callId = id, name = '', args, output } = part.tool_call;
  const json = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  const call: Agents.ToolCall = { id: callId, name, type: ToolCallTypes.TOOL_CALL };
  return [
    {
      wait: TOKEN_MS,
      frame: {
        event: StepEvents.ON_RUN_STEP,
        data: {
          id,
          runId,
          index,
          type: StepTypes.TOOL_CALLS,
          stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: [{ ...call, args: '' }] },
          usage: null,
        },
      },
    },
    ...tokens(json).map((chunk) => ({
      wait: TOKEN_MS,
      frame: {
        event: StepEvents.ON_RUN_STEP_DELTA as const,
        data: {
          id,
          delta: { type: StepTypes.TOOL_CALLS, tool_calls: [{ id: callId, args: chunk }] },
        },
      },
    })),
    {
      wait: TOOL_MS,
      frame: {
        event: StepEvents.ON_RUN_STEP_COMPLETED,
        data: {
          result: {
            id,
            index,
            tool_call: { ...call, args: json, output: output ?? '' },
          },
        },
      },
    },
  ];
}

/** What a call returned beside its output, which the server writes once the call is over. */
function recordAttachments(part: StoredContentPart, reply: TMessage): Beat[] {
  if (part.type !== ContentTypes.TOOL_CALL || !('id' in part.tool_call)) return [];
  const { id } = part.tool_call;
  const { messageId } = reply;
  const conversationId = reply.conversationId ?? '';
  return (reply.attachments ?? [])
    .filter(({ toolCallId }) => toolCallId === id)
    .map((attachment) => ({
      wait: TOKEN_MS,
      frame: { event: 'attachment', data: { ...attachment, messageId, conversationId } },
    }));
}

/** A stored turn as the frames its server would have written, so one fixture serves both. */
export function recordTurn(prompt: TMessage, reply: TMessage): Beat[] {
  const created: ChatFrame = {
    created: true,
    message: { ...prompt, responseMessageId: reply.messageId },
    turn: { responseMessageId: reply.messageId },
  };
  const final: ChatFrame = {
    final: true,
    terminalStatus: 'complete',
    requestMessage: prompt,
    responseMessage: reply,
    conversation: { conversationId: reply.conversationId },
  };
  return [
    { wait: TOKEN_MS, frame: created },
    ...(reply.content ?? []).flatMap((part, index) => [
      ...recordPart(part, reply.messageId, index),
      ...recordAttachments(part, reply),
    ]),
    { wait: TOKEN_MS, frame: final },
  ];
}

/** The steps these beats opened, and the reply as far as they wrote it. */
export function partial(
  reply: TMessage,
  beats: Beat[],
): { runSteps: Agents.RunStep[]; content: StoredContentPart[] } {
  const runSteps: Agents.RunStep[] = [];
  const written = new Map<string, string>();
  const outputs = new Map<string, string>();
  const write = (id: string, value = '') => written.set(id, (written.get(id) ?? '') + value);
  for (const { frame } of beats) {
    if (!('event' in frame)) continue;
    if (frame.event === StepEvents.ON_RUN_STEP) runSteps.push(frame.data);
    if (
      frame.event === StepEvents.ON_MESSAGE_DELTA ||
      frame.event === StepEvents.ON_REASONING_DELTA
    ) {
      const [part] = frame.data.delta.content ?? [];
      if ('text' in part) write(frame.data.id, part.text);
      if ('think' in part) write(frame.data.id, part.think);
    }
    if (frame.event === StepEvents.ON_RUN_STEP_DELTA) {
      write(frame.data.id, frame.data.delta.tool_calls?.[0].args);
    }
    if (frame.event === StepEvents.ON_RUN_STEP_COMPLETED && frame.data.result) {
      outputs.set(frame.data.result.id, frame.data.result.tool_call?.output ?? '');
    }
  }
  const content = runSteps.map(({ id, index }): StoredContentPart => {
    const part = reply.content?.[index];
    const value = written.get(id) ?? '';
    if (part?.type === ContentTypes.THINK) return { type: part.type, think: value };
    if (part?.type !== ContentTypes.TOOL_CALL || !('args' in part.tool_call)) {
      return { type: ContentTypes.TEXT, text: value };
    }
    const output = outputs.get(id);
    const progress = output == null ? 0.1 : 1;
    return {
      type: part.type,
      tool_call: { ...part.tool_call, args: value, output, progress, runStepStatus: undefined },
    };
  });
  return { runSteps, content };
}

/** The frame a client that joins after `beats` is sent. */
export function snapshot(prompt: TMessage, reply: TMessage, beats: Beat[]): ChatFrame {
  const { runSteps, content } = partial(reply, beats);
  return {
    sync: true,
    resumeState: {
      conversationId: reply.conversationId ?? undefined,
      responseMessageId: reply.messageId,
      sender: reply.sender ?? undefined,
      userMessage: {
        messageId: prompt.messageId,
        conversationId: prompt.conversationId ?? undefined,
        parentMessageId: prompt.parentMessageId ?? undefined,
        text: prompt.text,
      },
      runSteps,
      aggregatedContent: content,
    },
  };
}
