import { ContentTypes } from 'librechat-data-provider';
import type { HookInputByEvent } from '@librechat/agents';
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

/**
 * Corrects the outcome of the calls that the reviewer kept from running, before a label is written
 * for the batch. The run reports a comment as the successful output of the tool, so a label written
 * from that says the work was done, and it reports a rejection as an error of the tool.
 *
 * The decision is looked up by call id. The run has the ones it resumed with, and a call decided
 * at an earlier pause carries its own on the stored part, which a call decided just now gets only
 * after the run. The reviewer's words are taken from the output, so they are cut and hidden like it.
 */
export function describeDecidedEntries({
  entries,
  decisions,
  parts,
}: {
  entries: BatchEntry[];
  /** Absent on a run that did not resume from a pause, where nothing was decided. */
  decisions?: ReviewedDecisions;
  parts: ReadonlyArray<DecidedPart | null | undefined>;
}): BatchEntry[] {
  if (decisions == null) {
    return entries;
  }
  const byCall = new Map<unknown, unknown>();
  for (const part of parts) {
    if (part?.type === ContentTypes.TOOL_CALL && part.tool_call?.approval?.decision != null) {
      byCall.set(part.tool_call.id, part.tool_call.approval.decision);
    }
  }
  for (const { tool_call_id, decision } of decisions) {
    byCall.set(tool_call_id, decision);
  }
  return entries.map((entry) => {
    const decision = byCall.get(entry.toolUseId);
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
}
