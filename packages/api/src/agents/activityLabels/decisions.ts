import { ContentTypes } from 'librechat-data-provider';
import type { HookInputByEvent, RunStep } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';

type BatchEntry = HookInputByEvent['PostToolBatch']['entries'][number];

/** What the reviewer decided about each call of a paused run, as the run resumes with it. */
export type ReviewedDecisions = ReadonlyArray<
  Pick<Agents.ToolApprovalResolution, 'tool_call_id' | 'decision'>
>;

/** The part of a stored tool call that names its decision. */
interface DecidedPart {
  type?: unknown;
  tool_call?: { id?: unknown; approval?: { decision?: unknown } };
}

/** The opening of a not executed call's outcome. The reviewer's own words follow it. */
const NOT_EXECUTED = {
  reject: 'NOT EXECUTED, nothing was done. The user rejected this call: ',
  respond: 'NOT EXECUTED, nothing was done. The user answered instead: ',
};

interface Review {
  decisions?: ReviewedDecisions;
  steps?: readonly RunStep[];
  parts: ReadonlyArray<DecidedPart | null | undefined>;
}

/** Each header tracks its own view of the paused batch. Providers can reuse a call id
 * on the very next turn. Match the resumed step and consume each decision once, even
 * when an older checkpoint or the batch entry lacks a step id. */
export function createEntryDescriber({
  decisions,
  steps,
  parts,
}: Review): (entries: BatchEntry[]) => BatchEntry[] {
  if (decisions == null) {
    return (entries: BatchEntry[]) => entries;
  }
  const pending = new Map<string, { decision: unknown; stored?: boolean; step?: string }>();
  for (const part of parts) {
    const call = part?.tool_call;
    if (part?.type === ContentTypes.TOOL_CALL && typeof call?.id === 'string' && call.id) {
      // A newer undecided part also supersedes an earlier review with the same id.
      if (call.approval?.decision != null) {
        pending.set(call.id, { decision: call.approval.decision, stored: true });
      } else {
        pending.delete(call.id);
      }
    }
  }
  for (const { tool_call_id, decision } of decisions) {
    if (tool_call_id) {
      pending.set(tool_call_id, { decision });
    }
  }
  for (const { id, stepDetails } of steps ?? []) {
    if (stepDetails.type === 'tool_calls' && id) {
      for (const call of stepDetails.tool_calls ?? []) {
        const review = call.id ? pending.get(call.id) : undefined;
        if (review) {
          review.step = id;
        }
      }
    }
  }
  let resumed = true;
  return (entries: BatchEntry[]): BatchEntry[] => {
    if (!entries.length || !pending.size) {
      return entries;
    }
    // Only the interrupted batch can replay earlier decisions without a matching step.
    const replay = resumed;
    resumed = false;
    return entries.map((entry) => {
      const review = pending.get(entry.toolUseId);
      if (!review) {
        return entry;
      }
      const { step, decision } = review;
      if (step && entry.stepId ? step !== entry.stepId : review.stored && !replay) {
        return entry;
      }
      pending.delete(entry.toolUseId);
      if (decision !== 'reject' && decision !== 'respond') {
        return entry;
      }
      const words = entry.status === 'error' ? entry.error : entry.toolOutput;
      return {
        ...entry,
        status: 'success',
        error: undefined,
        toolOutput: `${NOT_EXECUTED[decision]}${typeof words === 'string' ? words : ''}`,
      };
    });
  };
}

/** Describe a single batch independently of any later batches in the run. */
export function describeDecidedEntries({
  entries,
  ...review
}: Review & { entries: BatchEntry[] }): BatchEntry[] {
  return createEntryDescriber(review)(entries);
}
