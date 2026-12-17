import {
  isCodeEnvironmentMode,
  isCodeWorkspaceSelections,
  canonicalizeCodeWorkspaceSelections,
} from 'librechat-data-provider';
import type {
  CodeEnvironmentMode,
  CodeWorkspaceSelection,
  TConversation,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RunGrantExecution } from '~/agents/authority/execution';
import { CodeWorkspaceSelectionError, validateScheduleWorkspaceSources } from './capabilities';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { resolveCodeEnvironmentMoveVersion } from './config';

export interface ConversationCodeEnvironmentDecision {
  mode: CodeEnvironmentMode;
  codeWorkspaces?: CodeWorkspaceSelection[];
}

export type StoredConversationDecision = Pick<
  TConversation,
  'codeEnvironmentMode' | 'codeWorkspaces'
> & {
  conversationId?: string;
  codeEnvironmentRevision?: number;
  /** Read in the same snapshot as the workspaces, so a lane report can be fenced by exactly the
   *  attachment the run was admitted on. Absent when the read did not carry it. */
  codeAttachmentEpoch?: number;
};

function canonicalSelections(selections: CodeWorkspaceSelection[]): CodeWorkspaceSelection[] {
  return canonicalizeCodeWorkspaceSelections(selections);
}

function sameSelections(left: CodeWorkspaceSelection[], right: CodeWorkspaceSelection[]): boolean {
  return JSON.stringify(canonicalSelections(left)) === JSON.stringify(canonicalSelections(right));
}

function validateDecision(mode: unknown, selections: unknown): ConversationCodeEnvironmentDecision {
  if (!isCodeEnvironmentMode(mode)) {
    throw new CodeWorkspaceSelectionError('invalid');
  }
  if (mode === 'without_attached') {
    if (
      selections !== undefined &&
      (!isCodeWorkspaceSelections(selections) || selections.length > 0)
    ) {
      throw new CodeWorkspaceSelectionError('invalid');
    }
    return { mode };
  }
  if (!isCodeWorkspaceSelections(selections) || selections.length === 0) {
    throw new CodeWorkspaceSelectionError('required');
  }
  return { mode, codeWorkspaces: canonicalSelections(selections) };
}

/**
 * Whether the conversation already recorded a decision. A chat whose turns never involved a
 * code-capable agent stores neither field, so it has nothing to seal: switching one to a coding
 * agent still gets to decide. Sealing that state instead would report `without_attached` for a
 * choice its owner never made, and reject the selection they go on to make.
 */
function holdsDecision(conversation: StoredConversationDecision): boolean {
  return conversation.codeEnvironmentMode != null || (conversation.codeWorkspaces?.length ?? 0) > 0;
}

/** Reads the decision a conversation holds; legacy rows infer it from their selections. */
function readPersistedDecision(
  conversation: StoredConversationDecision,
): ConversationCodeEnvironmentDecision {
  const mode =
    conversation.codeEnvironmentMode ??
    (conversation.codeWorkspaces?.length ? 'attached' : 'without_attached');
  return validateDecision(mode, conversation.codeWorkspaces);
}

/** Why a request's own workspace choice is malformed, before anything is looked up for it. */
export function describeInvalidCodeDecision(request: {
  code_environment_mode?: unknown;
  code_workspaces?: unknown;
}): string | undefined {
  if (
    request.code_environment_mode !== undefined &&
    !isCodeEnvironmentMode(request.code_environment_mode)
  ) {
    return 'code_environment_mode is invalid';
  }
  if (
    request.code_workspaces !== undefined &&
    !isCodeWorkspaceSelections(request.code_workspaces)
  ) {
    return 'code_workspaces must contain unique environment/workspace selections';
  }
  return undefined;
}

/** Resolves one immutable conversation choice before attached tools are registered. */
export function resolveConversationCodeEnvironmentDecision({
  conversationId,
  requestedMode,
  requestedSelections,
  defaultSelections,
  conversation,
}: {
  conversationId: string;
  requestedMode?: unknown;
  requestedSelections?: unknown;
  /** Set by trusted admission, never by a request body. */
  defaultSelections?: CodeWorkspaceSelection[];
  conversation?: StoredConversationDecision | null;
}): ConversationCodeEnvironmentDecision {
  if (
    conversation != null &&
    conversation.conversationId === conversationId &&
    holdsDecision(conversation)
  ) {
    const persisted = readPersistedDecision(conversation);
    if (requestedMode !== undefined && requestedMode !== persisted.mode) {
      throw new CodeWorkspaceSelectionError('locked');
    }
    if (
      persisted.mode === 'attached' &&
      requestedSelections !== undefined &&
      (!isCodeWorkspaceSelections(requestedSelections) ||
        !sameSelections(requestedSelections, persisted.codeWorkspaces ?? []))
    ) {
      throw new CodeWorkspaceSelectionError('locked');
    }
    if (
      persisted.mode === 'without_attached' &&
      requestedSelections !== undefined &&
      (!isCodeWorkspaceSelections(requestedSelections) || requestedSelections.length > 0)
    ) {
      throw new CodeWorkspaceSelectionError('locked');
    }
    return persisted;
  }

  if (requestedMode !== undefined && !isCodeEnvironmentMode(requestedMode)) {
    throw new CodeWorkspaceSelectionError('invalid');
  }
  const selections =
    requestedMode === undefined && requestedSelections === undefined
      ? defaultSelections
      : requestedSelections;
  const mode =
    requestedMode ??
    (isCodeWorkspaceSelections(selections) && selections.length > 0
      ? 'attached'
      : 'without_attached');
  return validateDecision(mode, selections);
}

export interface ConversationCodeEnvironmentMove {
  mode: CodeEnvironmentMode;
  codeWorkspaces?: CodeWorkspaceSelection[];
}

/**
 * Validates an owner's explicit replacement of a sealed decision. Attach, detach, moves and
 * missing-workspace recovery replace the whole decision without changing history or copying files.
 * The caller must verify live registration of every target and, for same-environment replacements,
 * absence of the previous workspace. `from` repeats the stored selections so stale clients cannot
 * replace a decision they have not seen. Undecided chats record their first decision on submission.
 */
export function resolveConversationCodeEnvironmentMove({
  conversation,
  from,
  to,
}: {
  conversation: StoredConversationDecision;
  from: unknown;
  to: unknown;
}): ConversationCodeEnvironmentMove {
  if (!holdsDecision(conversation)) {
    throw new CodeWorkspaceSelectionError('locked');
  }
  const persisted = readPersistedDecision(conversation);
  const sealed = persisted.codeWorkspaces ?? [];
  if (!isCodeWorkspaceSelections(from) || !sameSelections(from, sealed)) {
    throw new CodeWorkspaceSelectionError('locked');
  }
  if (!isCodeWorkspaceSelections(to)) {
    throw new CodeWorkspaceSelectionError('invalid');
  }
  if (to.length === 0) {
    if (persisted.mode !== 'attached') {
      throw new CodeWorkspaceSelectionError('locked');
    }
    return { mode: 'without_attached' };
  }
  if (persisted.mode === 'without_attached') {
    return { mode: 'attached', codeWorkspaces: canonicalSelections(to) };
  }
  if (sameSelections(to, sealed)) {
    throw new CodeWorkspaceSelectionError('locked');
  }
  return { mode: 'attached', codeWorkspaces: canonicalSelections(to) };
}

type PersistableDecisionFields = Pick<
  StoredConversationDecision,
  'codeEnvironmentMode' | 'codeWorkspaces'
>;

/**
 * Returns the decision fields a run may persist. A stored conversation keeps the decision it
 * already holds, because only its owner's explicit move replaces one: a run from any ingress that
 * settles after a move would otherwise write its run-start decision back over it. A legacy row
 * records the mode it inferred without touching the selections it already stores. A caller that
 * never resolved a decision falls back to the fields its request carried, under the same rule.
 */
export function resolvePersistableCodeEnvironmentDecision({
  conversationId,
  decision,
  conversation,
  requested,
}: {
  conversationId: string;
  decision?: ConversationCodeEnvironmentDecision | null;
  conversation?: StoredConversationDecision | null;
  requested?: PersistableDecisionFields | null;
}): PersistableDecisionFields {
  const candidate: PersistableDecisionFields =
    decision != null
      ? {
          codeEnvironmentMode: decision.mode,
          ...(decision.codeWorkspaces != null && { codeWorkspaces: decision.codeWorkspaces }),
        }
      : {
          ...(requested?.codeEnvironmentMode != null && {
            codeEnvironmentMode: requested.codeEnvironmentMode,
          }),
          ...(requested?.codeWorkspaces != null && { codeWorkspaces: requested.codeWorkspaces }),
        };
  if (conversation == null || conversation.conversationId !== conversationId) {
    return candidate;
  }
  /* A saved chat that held no decision records the one this run establishes, selections included:
   * writing the mode alone would leave `attached` without the selections the next turn validates. */
  if (!holdsDecision(conversation)) {
    return candidate;
  }
  if (conversation.codeEnvironmentMode != null || candidate.codeEnvironmentMode == null) {
    return {};
  }
  return { codeEnvironmentMode: candidate.codeEnvironmentMode };
}

/** When moves are enabled, every ingress must publish its active job before calling this and
 * keep it active through the fenced read. Otherwise no transition can race the decision, so reuse
 * the owner-scoped conversation the ingress already loaded instead of writing an unused revision. */
export async function resolveAdmittedCodeEnvironmentDecision({
  appConfig,
  readDecision,
  schedule,
  ...request
}: Parameters<typeof resolveConversationCodeEnvironmentDecision>[0] & {
  appConfig: Pick<AppConfig, 'endpoints'> | undefined;
  schedule?: Omit<
    Parameters<typeof validateScheduleWorkspaceSources>[0],
    'selections' | 'appConfig' | 'conversationId'
  > & {
    workspace?: RunGrantExecution['scheduleWorkspace'];
    expectsDefaults?: boolean;
    retryConversationId?: string;
    readRetryDecision?: (conversationId: string) => Promise<StoredConversationDecision | null>;
  };
  readDecision: (conversationId: string) => Promise<StoredConversationDecision | null | undefined>;
}): Promise<{
  decision: ConversationCodeEnvironmentDecision;
  conversation: StoredConversationDecision | null | undefined;
}> {
  let conversation = request.conversation;
  if (resolveCodeEnvironmentMoveVersion(appConfig) != null) {
    conversation = await readDecision(request.conversationId);
  } else if (conversation == null && schedule?.retryConversationId === request.conversationId) {
    // A replay arrives in new-chat form, so ingress has no loaded conversation to reuse.
    if (!schedule.readRetryDecision) throw new RunGrantPolicyError('binding_mismatch', '');
    conversation = await schedule.readRetryDecision(request.conversationId);
  }
  // A scheduled occurrence takes roots only from its sealed chat or trusted schedule defaults.
  const defaults = schedule?.workspace?.defaults;
  const sealed =
    conversation?.conversationId === request.conversationId && holdsDecision(conversation);
  if (!sealed && schedule?.expectsDefaults && defaults == null)
    throw new RunGrantPolicyError('binding_mismatch', '');
  const decision = resolveConversationCodeEnvironmentDecision({
    ...request,
    conversation,
    ...(schedule && {
      requestedMode: !sealed && defaults != null ? 'attached' : undefined,
      requestedSelections: !sealed ? (defaults ?? undefined) : undefined,
      defaultSelections: undefined,
    }),
  });
  if (schedule && decision.codeWorkspaces?.length) {
    if (!schedule.workspace) throw new RunGrantPolicyError('binding_mismatch', '');
    schedule.workspace.check();
    await validateScheduleWorkspaceSources({
      ...schedule,
      appConfig,
      conversationId: request.conversationId,
      selections: decision.codeWorkspaces,
    });
  }
  return {
    decision,
    // Keep owner-loaded metadata, but never the pre-admission environment fields. An absent
    // stored decision must remain absent; the submitted first choice is not persisted yet.
    conversation:
      conversation == null
        ? conversation
        : {
            ...request.conversation,
            ...conversation,
            codeEnvironmentMode: conversation.codeEnvironmentMode,
            codeWorkspaces: conversation.codeWorkspaces,
          },
  };
}
