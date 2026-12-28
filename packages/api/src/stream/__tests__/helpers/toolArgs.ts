import { ContentTypes } from 'librechat-data-provider';
import type { ResumeState, ServerSentEvent } from '~/types';

export interface SyncFrame {
  resumeState: ResumeState;
  pendingEvents: ServerSentEvent[];
}

const stepOf = (call: string): string => `step-${call}`;

/** A call as the SDK announces it: its step without arguments, then its first, named chunk. */
export const open = (call: string, index: number): ServerSentEvent => ({
  event: 'on_run_step',
  data: {
    id: stepOf(call),
    runId: 'run-1',
    index,
    type: 'tool_calls',
    stepDetails: {
      type: 'tool_calls',
      tool_calls: [{ id: call, name: 'create_artifact', args: {}, type: 'tool_call' }],
    },
  },
});

export const first = (call: string, args = ''): ServerSentEvent => ({
  event: 'on_run_step_delta',
  data: {
    id: stepOf(call),
    delta: {
      type: 'tool_calls',
      tool_calls: [{ index: 0, id: call, name: 'create_artifact', args }],
    },
  },
});

/** Every later chunk names neither the call nor the tool. */
export const piece = (call: string, args: string): ServerSentEvent => ({
  event: 'on_run_step_delta',
  data: { id: stepOf(call), delta: { type: 'tool_calls', tool_calls: [{ index: 0, args }] } },
});

export const settle = (call: string, args: string): ServerSentEvent => ({
  event: 'on_run_step_completed',
  data: {
    result: {
      id: stepOf(call),
      index: 0,
      type: 'tool_call',
      tool_call: { id: call, name: 'create_artifact', args, output: 'saved', progress: 1 },
    },
  },
});

export const writtenArgs = ({ resumeState }: SyncFrame, call: string): unknown =>
  resumeState.aggregatedContent
    ?.map((part) => (part.type === ContentTypes.TOOL_CALL ? part.tool_call : undefined))
    .find((toolCall) => toolCall?.id === call)?.args;

const chunkArgs = (event: ServerSentEvent, call: string): string => {
  if (!('event' in event) || event.event !== 'on_run_step_delta') {
    return '';
  }
  const { id, delta } = event.data as {
    id: string;
    delta: { tool_calls?: Array<{ args?: string }> };
  };
  return id === stepOf(call) ? (delta.tool_calls ?? []).map(({ args }) => args ?? '').join('') : '';
};

/** What the browser ends up with: the snapshot's text, then every chunk it is sent. */
export const argsFor = (
  { frame, live }: { frame: SyncFrame; live: ServerSentEvent[] },
  call: string,
): string => {
  const written = writtenArgs(frame, call);
  return [...frame.pendingEvents, ...live].reduce(
    (text, event) => text + chunkArgs(event, call),
    typeof written === 'string' ? written : '',
  );
};
