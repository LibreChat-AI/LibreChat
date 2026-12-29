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
export function createEntryDescriber({ decisions, steps, parts }: Review) {
  if (decisions == null) {
    return (entries: BatchEntry[]) => entries;
  }
  const stored = new Map<string, unknown>();
  for (const part of parts) {
    const call = part?.tool_call;
    if (part?.type === ContentTypes.TOOL_CALL && typeof call?.id === 'string' && call.id) {
      // A newer undecided part also supersedes an earlier review with the same id.
      stored.set(call.id, call.approval?.decision);
    }
  }
  const pending = new Map<string, Agents.ToolApprovalResolution['decision']>();
  for (const { tool_call_id, decision } of decisions) {
    if (tool_call_id) {
      pending.set(tool_call_id, decision);
    }
  }
  const stepIds = new Map<string, string>();
  for (const { id, stepDetails } of steps ?? []) {
    if (stepDetails.type === 'tool_calls' && id) {
      for (const call of stepDetails.tool_calls ?? []) {
        if (call.id && (pending.has(call.id) || stored.has(call.id))) {
          stepIds.set(call.id, id);
        }
      }
    }
  }
  let resumed = true;
  return (entries: BatchEntry[]): BatchEntry[] => {
    if (!entries.length) {
      return entries;
    }
    // Only the interrupted batch can replay earlier decisions without a matching step.
    const replay = resumed;
    resumed = false;
    return entries.map((entry) => {
      const step = stepIds.get(entry.toolUseId);
      if (step && entry.stepId && step !== entry.stepId) {
        return entry;
      }
      const decision =
        pending.get(entry.toolUseId) ??
        (replay || (step && entry.stepId === step) ? stored.get(entry.toolUseId) : undefined);
      stored.delete(entry.toolUseId);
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
export function describeDecidedEntries({ entries, ...review }: Review & { entries: BatchEntry[] }) {
  return createEntryDescriber(review)(entries);
}
