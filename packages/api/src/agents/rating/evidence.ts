import type { DecisionState } from '@librechat/agents/decisions';
import { readIntent, stripIntentArg } from '../intent';
import { isBackgroundRequested } from '../background';

/** A call that gave a result, as its completed step describes it. */
export interface RatedCall {
  stepId: string;
  /** The provider's id, which it may repeat in another step. */
  id?: string;
  name: string;
  args?: unknown;
  output?: unknown;
  /** Set to `blocks` when the output is a list of content blocks as JSON. */
  outputFormat?: string;
}

export interface Evidence {
  /** What the rating model is shown. */
  state: DecisionState;
  /** Whether the output was shortened for the rating model only: the agent got all of it. */
  gap: boolean;
}

const INPUT_CHARS = 2_000;
/** The mark the SDK leaves in an output that was too long for the agent. */
const CUT_BEFORE = /… \[truncated: (\d+) chars exceeded \d+ limit\] …/;

const count = (value: number): string => value.toLocaleString('en-US');

/** The start and the end, with the size of the gap between them. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.ceil(limit / 2);
  const gap = `[${count(text.length - limit)} characters left out here]`;
  return `${text.slice(0, head)}\n${gap}\n${text.slice(text.length - (limit - head))}`;
}

/** The text of an output. Nothing for one that also holds an image or a file: it cannot be judged. */
function readOutput({ output, outputFormat }: RatedCall): string | undefined {
  if (typeof output !== 'string') return;
  if (outputFormat !== 'blocks') return output;
  try {
    const blocks: unknown = JSON.parse(output);
    if (!Array.isArray(blocks) || !blocks.every((block) => block?.type === 'text')) return;
    return blocks.map((block) => String(block.text ?? '')).join('\n');
  } catch {
    return;
  }
}

/** Numbers of our own, sent beside the output, so nothing inside the output can pass as them. */
function describe(output: string, limit: number): { facts: string; gap: boolean } {
  const size = Number(CUT_BEFORE.exec(output)?.[1] ?? 0);
  const got = output.length;
  const partial = size > got;
  const long = got > limit;
  const agent = partial ? `The agent got ${count(got)}.` : 'The agent got all.';
  const shown = long
    ? `Shown here: the first and last ${count(Math.floor(limit / 2))}.`
    : 'All is shown.';
  return {
    facts: `The output has ${count(Math.max(size, got))} characters. ${agent} ${shown}`,
    gap: long && !partial,
  };
}

/**
 * What the rating model is shown of a call. Nothing for a call that says no intent, and for one that
 * went to the background: its output only says that it was started.
 */
export function getEvidence(call: RatedCall, limit: number): Evidence | undefined {
  if (isBackgroundRequested(call.args)) return;
  const intent = readIntent(call.args);
  const output = intent && readOutput(call);
  if (!intent || !output) return;
  const args = stripIntentArg(call.args);
  const input = typeof args === 'string' ? args : (JSON.stringify(args) ?? '');
  const { facts, gap } = describe(output, limit);
  return {
    gap,
    state: {
      facts,
      tool: call.name,
      intent,
      input: shorten(input, INPUT_CHARS),
      output: shorten(output, limit),
    },
  };
}
