import type { Message, Part } from '@a2a-js/sdk';

/**
 * A2A itself has no way to say "this part is a tool call". Google ADK marks such parts in their
 * metadata, tRPC-Agent uses the same marks without the prefix, and other frameworks read them, so
 * this is the convention that is read here. Everything about it is in this file.
 */
export interface A2AStep {
  /** A note is a step of its own, already done. */
  kind: 'call' | 'result' | 'note';
  id: string;
  name: string;
  /** The part as the remote agent sent it: untrusted, and not limited in size. */
  data: Record<string, unknown>;
  /** The remote agent's task waits for the result of this call. */
  waits: boolean;
}

export interface A2AContent {
  text: string;
  thoughts: string;
  steps: A2AStep[];
}

/** Where AgentStack puts what its agents did: on a message, and not on a part. */
const TRAJECTORY = 'https://a2a-extensions.agentstack.beeai.dev/ui/trajectory/v1';

/** ADK's own calls for a person: approve a tool, or hand over a credential. */
export const ADK_CONFIRMATION = 'adk_request_confirmation';
export const ADK_CREDENTIAL = 'adk_request_credential';

/** With the name for a step that has none, which is the same for a call and its result. */
const STEP_MARKS: ReadonlyMap<unknown, Pick<A2AStep, 'kind' | 'name'>> = new Map([
  ['function_call', { kind: 'call', name: 'function_call' }],
  ['function_response', { kind: 'result', name: 'function_call' }],
  ['tool_call', { kind: 'call', name: 'tool_call' }],
  ['tool_response', { kind: 'result', name: 'tool_call' }],
  ['executable_code', { kind: 'call', name: 'executable_code' }],
  ['code_execution_result', { kind: 'result', name: 'executable_code' }],
]);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const readString = (value: unknown): string => (typeof value === 'string' ? value : '');

export function readStep({ content, metadata }: Part): A2AStep | undefined {
  if (content?.$case !== 'data') return undefined;
  const mark = STEP_MARKS.get(metadata?.adk_type ?? metadata?.type);
  if (!mark) return undefined;
  const { kind } = mark;
  const data = isRecord(content.value) ? content.value : {};
  return {
    kind,
    data,
    id: readString(data.id),
    name: readString(data.name) || mark.name,
    waits: kind === 'call' && metadata?.adk_is_long_running === true,
  };
}

const isThought = ({ metadata }: Part): boolean =>
  metadata?.adk_thought === true || metadata?.thought === true;

/** Whether an event comes from an agent that reports in the way of Google ADK. */
export const isADKEvent = (metadata: Record<string, unknown> | undefined): boolean =>
  metadata != null && Object.keys(metadata).some((key) => key.startsWith('adk_'));

/**
 * Sorts the parts of a message or an artifact. What is neither a step nor a thought is the text,
 * as `render` puts it.
 */
export function readParts(
  parts: readonly Part[] = [],
  render: (part: Part) => string = () => '',
): A2AContent {
  const content: A2AContent = { text: '', thoughts: '', steps: [] };
  for (const part of parts) {
    const step = readStep(part);
    if (step) content.steps.push(step);
    else if (isThought(part) && part.content?.$case === 'text')
      content.thoughts += part.content.value;
    else content.text += render(part);
  }
  return content;
}

function readTrajectory({ messageId, metadata }: Message): A2AStep | undefined {
  const data: unknown = metadata?.[TRAJECTORY];
  if (!isRecord(data) || !(readString(data.title) || readString(data.content))) return undefined;
  return { kind: 'note', data, id: messageId, name: readString(data.title), waits: false };
}

export function readMessage(
  message: Message | undefined,
  render: (part: Part) => string,
): A2AContent {
  const content = readParts(message?.parts, render);
  const note = message && readTrajectory(message);
  if (note) content.steps.push(note);
  return content;
}

export function textPart(value: string): Part {
  return {
    content: { $case: 'text', value },
    mediaType: 'text/plain',
    metadata: undefined,
    filename: '',
  };
}

/** The result of a call that the remote agent waits for, in the form it reads. */
export function createResult(
  { id, name }: Pick<A2AStep, 'id' | 'name'>,
  response: Record<string, unknown>,
): Part {
  return {
    content: { $case: 'data', value: { id, name, response } },
    metadata: { adk_type: 'function_response' },
    mediaType: 'application/json',
    filename: '',
  };
}
