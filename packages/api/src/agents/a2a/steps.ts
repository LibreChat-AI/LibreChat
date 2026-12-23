import { StepTypes } from '@librechat/agents';
import { createHash, randomUUID } from 'node:crypto';
import { A2A_STEP_TOOL } from 'librechat-data-provider';
import { dispatchCustomEvent } from '@langchain/core/callbacks/dispatch';
import type { A2ARuntimeOptions, A2AStepArgs } from 'librechat-data-provider';
import type { Run } from '@librechat/agents';
import type { A2AStep } from './parts';
import { ADK_CONFIRMATION, ADK_CREDENTIAL, isRecord } from './parts';

type Graph = NonNullable<Awaited<ReturnType<typeof Run.create>>['Graph']>;

/** The steps that an answer shows already. A pause does not end the answer. */
export interface A2AShownSteps {
  /** The hashes of its calls and results. */
  seen: string[];
  /** The hashes of the calls that have no result yet. A result takes no new place in the limit. */
  open: string[];
  count: number;
}

interface Card {
  /** What the remote agent calls it. It stays here. */
  key: string;
  stepId: string;
  callId: string;
  args: A2AStepArgs;
}

const MAX_NAME_CHARS = 200;

/** The parts of a step that say which one it is, and not what it did. */
const IDENTITY = new Set(['id', 'name', 'group_id', 'title']);

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Which call a result belongs to: the first open one with the same id or, without one, name. */
const getKey = ({ id, name }: A2AStep): string => id || name;

/** The end of a card that waits for the user is told by the answer, and not by the first result. */
function readAwaited({ id, name, data }: A2AStep): string[] {
  const args = isRecord(data.args) ? data.args : {};
  const original = isRecord(args.originalFunctionCall) ? args.originalFunctionCall : {};
  const about = name === ADK_CONFIRMATION || name === ADK_CREDENTIAL ? original.id : undefined;
  return typeof about === 'string' ? [id, about] : [id];
}

const isQuestion = ({ name, waits }: A2AStep): boolean =>
  waits || name === ADK_CONFIRMATION || name === ADK_CREDENTIAL;

/**
 * Picks the steps to show. Agents repeat them: in the artifact that follows a message, and when a
 * task is read again. A call that waits for the user is no step, since it is shown as a question.
 */
export class StepFilter {
  private count: number;
  private readonly seen: Set<string>;
  private readonly awaited = new Set<string>();

  /** The hashes of the calls that have no result yet. */
  private readonly open: string[];

  constructor(
    private readonly limit: number,
    { seen, open = [], count }: Partial<A2AShownSteps> = {},
  ) {
    this.seen = new Set(seen);
    this.open = [...open];
    /** An older pause has no count. It has at least one hash for each step. */
    this.count = count ?? this.seen.size;
  }

  take(steps: readonly A2AStep[]): A2AStep[] {
    return steps.filter((step) => this.accept(step));
  }

  private accept(step: A2AStep): boolean {
    const { kind, id, data } = step;
    if (isQuestion(step)) {
      if (kind === 'call') readAwaited(step).forEach((key) => this.awaited.add(key));
      return false;
    }
    if (kind === 'result' && id && this.awaited.has(id)) return false;
    const hash = digest(JSON.stringify([kind, id || data]));
    if (this.seen.has(hash)) return false;
    const key = digest(getKey(step));
    const at = kind === 'result' ? this.open.indexOf(key) : -1;
    if (at >= 0) {
      this.open.splice(at, 1);
    } else {
      if (this.count >= this.limit) return false;
      this.count += 1;
    }
    if (kind === 'call') this.open.push(key);
    this.seen.add(hash);
    return true;
  }

  /** What to carry over a pause, so that the next leg does not repeat it. */
  snapshot(): A2AShownSteps {
    return { seen: [...this.seen], open: [...this.open], count: this.count };
  }
}

/** The text of an input or a result, as short as the remote agent's data can be written. */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || (isRecord(value) && Object.keys(value).length === 0)) return '';
  return JSON.stringify(value);
}

const pickRest = (data: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(data).filter(([key]) => !IDENTITY.has(key)));

const readInput = ({ data }: A2AStep): string =>
  render('args' in data ? data.args : pickRest(data));

function readOutput({ kind, data }: A2AStep): string {
  if (kind === 'note') return render(data.content ?? undefined);
  return render('response' in data ? data.response : pickRest(data));
}

/** Characters that show nothing, and that JSON writes with six each. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Cuts text to a number of bytes, and never through a character. */
function clip(value: string, limit: number): { text: string; cut: boolean } {
  const text = value.replace(CONTROL, '');
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= limit) return { text, cut: false };
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  return { text: decoder.decode(bytes.subarray(0, limit), { stream: true }), cut: true };
}

/**
 * Puts the steps of a remote agent into the answer, as cards of finished tool calls. They go
 * through the graph's own run steps, so they are streamed, stored and closed by a Stop as any
 * other. The graph is never asked to run them.
 */
export class StepCards {
  private readonly open: Card[] = [];

  constructor(
    private readonly graph: Graph,
    private readonly options: Pick<A2ARuntimeOptions, 'maxStepBytes'>,
  ) {}

  private get metadata(): Record<string, unknown> {
    return this.graph.config?.metadata ?? {};
  }

  async show(step: A2AStep, host: string): Promise<void> {
    const key = getKey(step);
    const at = step.kind === 'result' ? this.open.findIndex((card) => card.key === key) : -1;
    if (at >= 0) {
      const [card] = this.open.splice(at, 1);
      return this.finish(card, step);
    }
    const card = await this.start(step, key, host);
    if (step.kind === 'call') this.open.push(card);
    else await this.finish(card, step);
  }

  private async start(step: A2AStep, key: string, host: string): Promise<Card> {
    const { graph, metadata } = this;
    const input = clip(step.kind === 'call' ? readInput(step) : '', this.options.maxStepBytes);
    /** The name comes first, so that it is still there when a long call is stored as a preview. */
    const args: A2AStepArgs = { tool: step.name.slice(0, MAX_NAME_CHARS), host, input: input.text };
    if (input.cut) args.cut = ['input'];
    const callId = `a2a_${randomUUID()}`;
    const call = { id: callId, name: A2A_STEP_TOOL, args: { ...args } };
    const stepId = await graph.dispatchRunStep(
      graph.getStepKey(metadata),
      { type: StepTypes.TOOL_CALLS, tool_calls: [{ ...call, type: 'tool_call' }] },
      metadata,
    );
    /** What comes next is no part of the text before the card, so the graph opens a block for it. */
    graph.messageIdsByStepKey.clear();
    return { key, stepId, callId, args };
  }

  private async finish({ stepId, callId, args }: Card, step: A2AStep): Promise<void> {
    const { graph, metadata } = this;
    const output = clip(readOutput(step), this.options.maxStepBytes);
    if (output.cut) args.cut = [...(args.cut ?? []), 'output'];
    const at = Date.now();
    const result = {
      id: stepId,
      type: 'tool_call',
      completed_at: at,
      index: graph.getRunStep(stepId)?.index ?? 0,
      tool_call: {
        id: callId,
        name: A2A_STEP_TOOL,
        args: JSON.stringify(args),
        output: output.text,
        progress: 1,
      },
    };
    const event = 'on_run_step_completed';
    const handler = graph.handlerRegistry?.getHandler(event);
    if (handler) await handler.handle(event, { result }, metadata, graph);
    else await dispatchCustomEvent(event, { result }, graph.config);
    await graph.recordStepCompletion(stepId, { toolCallId: callId, metadata, at });
  }

  /** Closes the calls that never got a result. A Stop or a failure closes them in the graph. */
  async close(): Promise<void> {
    const { metadata } = this;
    for (const { stepId } of this.open.splice(0)) {
      await this.graph.closeRunStep(stepId, 'completed', { metadata });
    }
  }
}
