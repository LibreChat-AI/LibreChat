import { hasConcreteConversationId } from '@librechat/chat';
import type { TConversation, TSubmission, CodeApprovalMode } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { updateConvoInAllQueries } from './convos';

type Approval = {
  mode?: CodeApprovalMode;
  id?: string;
  baseline?: Pick<TConversation, 'codeApprovalMode' | 'lastResponseMessageId'>;
};

/** A hydrated submission has a new conversation object but shares its launch's pick. */
const launches = new WeakMap<TSubmission['conversation'], Approval>();
const assigned = new WeakMap<QueryClient, Map<string, Approval>>();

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
  if (pick == null && hydrated != null) {
    pick = {};
    launches.set(submission.conversation, pick);
  }
  if (pick == null || (pick.id != null && pick.id !== id)) return;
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

/** A saved-chat selection supersedes a draft pick without changing normal saved-chat writes. */
export function updateAssignedApproval(
  client: QueryClient,
  id: string,
  mode: CodeApprovalMode,
): void {
  const pick = assigned.get(client)?.get(id);
  if (pick == null) return;
  pick.mode = mode;
  refreshDraftApproval(client, id);
}

export function refreshDraftApproval(client: QueryClient, id: string): void {
  if (assigned.get(client)?.has(id)) {
    updateConvoInAllQueries(client, id, (record) => applyDraftApproval(client, record));
  }
}

export function applyDraftApproval(client: QueryClient, record: TConversation): TConversation {
  const id = record.conversationId;
  const mode = id == null ? undefined : assigned.get(client)?.get(id)?.mode;
  return mode == null || mode === record.codeApprovalMode
    ? record
    : { ...record, codeApprovalMode: mode };
}

/** Apply only the local field, and yield when the server persists a different decision. */
export function mergeDraftApproval(client: QueryClient, record: TConversation): TConversation {
  const id = record.conversationId;
  if (id == null) return record;
  const picks = assigned.get(client);
  const pick = picks?.get(id);
  if (pick == null) return record;
  const baseline = pick.baseline;
  if (
    record.codeApprovalMode === pick.mode ||
    (baseline != null &&
      (record.codeApprovalMode !== baseline.codeApprovalMode ||
        (baseline.lastResponseMessageId != null &&
          record.lastResponseMessageId != null &&
          record.lastResponseMessageId !== baseline.lastResponseMessageId)))
  ) {
    picks?.delete(id);
    // A later callback for this same launch must not re-publish a superseded choice.
    pick.mode = undefined;
    return record;
  }
  if (baseline == null || baseline.lastResponseMessageId == null) {
    pick.baseline = {
      codeApprovalMode: record.codeApprovalMode,
      lastResponseMessageId: record.lastResponseMessageId,
    };
  }
  return applyDraftApproval(client, record);
}

export function forgetDraftApproval(client: QueryClient, id: string): void {
  const picks = assigned.get(client);
  const pick = picks?.get(id);
  if (pick != null) pick.mode = undefined;
  picks?.delete(id);
}
