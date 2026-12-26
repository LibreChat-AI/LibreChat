import { dataService } from 'librechat-data-provider';
import { hasConcreteConversationId } from '@librechat/chat';
import type { TConversation, TSubmission, CodeApprovalMode } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { updateConvoInAllQueries } from './convos';

type Approval = {
  mode?: CodeApprovalMode;
  id?: string;
  savedSelection?: boolean;
  selectionGenerationCreatedAt?: number;
  baseline?: { mode?: CodeApprovalMode; response?: string | null };
};

/** A hydrated submission has a new conversation object but shares its launch's pick. */
const launches = new WeakMap<TSubmission['conversation'], Approval>();
const assigned = new WeakMap<QueryClient, Map<string, Approval>>();

/** Picks belong to the session that made them. */
export function clearDraftApprovals(client: QueryClient): void {
  assigned.delete(client);
}

function publish(client: QueryClient, pick: Approval): void {
  if (pick.id == null || pick.mode == null) return;
  let picks = assigned.get(client);
  if (picks == null) assigned.set(client, (picks = new Map()));
  picks.set(pick.id, pick);
  refreshDraftApproval(client, pick.id);
}

export function pickDraftApproval(
  client: QueryClient,
  submission: TSubmission,
  mode: CodeApprovalMode,
): string | undefined {
  let pick = launches.get(submission.conversation);
  if (pick == null) {
    pick = {};
    launches.set(submission.conversation, pick);
  }
  pick.mode = mode;
  publish(client, pick);
  return pick.id;
}

export function adoptDraftApproval(
  client: QueryClient,
  submission: TSubmission,
  id: string,
  hydrated?: TSubmission,
): CodeApprovalMode | undefined {
  let pick = launches.get(submission.conversation);
  if (pick == null) {
    pick = {};
    launches.set(submission.conversation, pick);
  }
  if (pick.id != null && pick.id !== id) return;
  if (hasConcreteConversationId(id) && !id.startsWith('_')) {
    const assignedPick = assigned.get(client)?.get(id);
    if (assignedPick != null && assignedPick !== pick) return;
    pick.id = id;
    if (hydrated != null) launches.set(hydrated.conversation, pick);
    if (assignedPick == null) publish(client, pick);
  }
  return pick.mode;
}

export function recoverDraftApproval(
  client: QueryClient,
  submission: TSubmission,
  id: string,
  active: TSubmission | null,
): CodeApprovalMode | false | undefined {
  const pick = launches.get(submission.conversation);
  if (pick?.mode == null) return;
  if (!active?.conversation || launches.get(active.conversation) !== pick) return false;
  return adoptDraftApproval(client, submission, id);
}

/** A final frame can establish the launch's saved baseline, but cannot replace it. */
export function settleDraftApproval(
  client: QueryClient,
  submission: TSubmission,
  record: Pick<TConversation, 'conversationId' | 'codeApprovalMode' | 'lastResponseMessageId'>,
): void {
  const { conversationId: id, codeApprovalMode: mode, lastResponseMessageId: response } = record;
  if (id == null || response == null) return;
  const pick = launches.get(submission.conversation);
  if (
    pick?.id !== id ||
    pick.mode == null ||
    pick.baseline?.response !== undefined ||
    assigned.get(client)?.get(id) !== pick
  ) {
    return;
  }
  pick.baseline = { mode, response };
}

/** Keep a saved chat's explicit choice until the server returns that choice. */
export function recordSavedApproval(
  client: QueryClient,
  id: string,
  mode: CodeApprovalMode,
  generationCreatedAt?: number,
): void {
  const pick = assigned.get(client)?.get(id) ?? { id };
  pick.mode = mode;
  pick.savedSelection = true;
  pick.selectionGenerationCreatedAt = generationCreatedAt;
  publish(client, pick);
}

export function readPendingApproval(
  client: QueryClient,
  id: string,
  generationCreatedAt?: number | null,
): CodeApprovalMode | undefined {
  const pick = assigned.get(client)?.get(id);
  if (
    pick?.selectionGenerationCreatedAt != null &&
    generationCreatedAt != null &&
    generationCreatedAt > pick.selectionGenerationCreatedAt
  ) {
    return undefined;
  }
  return pick?.mode;
}

export function refreshDraftApproval(client: QueryClient, id: string): void {
  if (assigned.get(client)?.has(id)) {
    updateConvoInAllQueries(client, id, (record) => applyDraftApproval(client, record));
  }
}

/** Project a pending pick onto a cache or pane record. This is never evidence of persistence. */
export function applyDraftApproval<T extends TConversation>(client: QueryClient, record: T): T {
  const id = record.conversationId;
  const mode = id == null ? undefined : assigned.get(client)?.get(id)?.mode;
  return mode == null || mode === record.codeApprovalMode
    ? record
    : { ...record, codeApprovalMode: mode };
}

/** Only an accepted raw server snapshot can acknowledge or replace a pending pick. */
export function mergeDraftApproval<T extends TConversation>(
  client: QueryClient,
  record: T,
  settled = false,
): T {
  const id = record?.conversationId;
  if (id == null) return record;
  const picks = assigned.get(client);
  const pick = picks?.get(id);
  if (pick == null) return record;
  const response = record.lastResponseMessageId;
  // A first-turn sign-in view has no saved settings or history to reconcile.
  if (record.codeApprovalMode == null && response == null && record.messages == null) {
    return applyDraftApproval(client, record);
  }
  const baseline = pick.baseline;
  if (
    record.codeApprovalMode === pick.mode ||
    (!pick.savedSelection &&
      baseline != null &&
      (record.codeApprovalMode !== baseline.mode ||
        (baseline.response !== undefined && response != null && response !== baseline.response)))
  ) {
    picks?.delete(id);
    // A later callback for this same launch must not re-publish a superseded choice.
    pick.mode = undefined;
    pick.baseline = {
      mode: record.codeApprovalMode,
      response: response ?? (settled ? null : baseline?.response),
    };
    return record;
  }
  if (baseline?.response === undefined) {
    // A settled snapshot with no reply is a known baseline, not a pending first reply.
    pick.baseline = {
      mode: record.codeApprovalMode,
      response: response ?? (settled ? null : undefined),
    };
  }
  return applyDraftApproval(client, record);
}

/** The detail query can be shared by observers, navigation, and Open Beside. */
export async function fetchConversationRecord(
  client: QueryClient,
  id: string,
  request?: { readonly signal?: AbortSignal },
  settled = false,
) {
  const record = await dataService.getConversationById(id);
  // Let an unobserved read finish warming the cache, but not an explicitly canceled one.
  request?.signal?.throwIfAborted();
  return record?.conversationId === id ? mergeDraftApproval(client, record, settled) : record;
}

export function forgetDraftApproval(
  client: QueryClient,
  submission: TSubmission,
  id: string,
): void {
  const pick = launches.get(submission.conversation);
  if (pick?.id !== id) return;
  const picks = assigned.get(client);
  if (picks?.get(id) === pick) picks.delete(id);
  pick.id = undefined;
  pick.mode = undefined;
  pick.baseline = undefined;
}
