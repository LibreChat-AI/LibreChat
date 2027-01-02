import { createElement, createContext, useContext } from 'react';
import { atomFamily } from 'jotai/utils';
import { atom, useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type {
  Agents,
  TMessage,
  FollowAccess,
  ToolInputAnswer,
  TEphemeralAgent,
  CodeApprovalMode,
} from 'librechat-data-provider';
import type { ReactNode, SetStateAction } from 'react';
import type { Atom, WritableAtom } from 'jotai';
import type { SubscribeRequest } from '../core/parts/subscribe';
import type { ScheduleRequest } from '../core/parts/schedule';
import type { Family } from './steer/family';
import { activeGenerationCreatedAtByConvoId } from './steer/atoms';
import { buildApprovalPreviews } from '../core/parts/approval';
import { releaseSeatsAtom } from './seats';

/**
 * The server-owned pending action for one conversation.
 *
 * Kept outside message rendering so the composer and timeline can project the
 * same action without making mounted cards the source of truth. This state is
 * memory-only: reload hydration comes from the stream status endpoint.
 */
export const pendingApprovalActionFamily: Family<Agents.PendingAction | null> = atomFamily(
  (_conversationId: string) => {
    const current = atom<Agents.PendingAction | null>(null);
    return atom(
      (get) => get(current),
      (get, set, update: SetStateAction<Agents.PendingAction | null>) => {
        const previous = get(current);
        const next = typeof update === 'function' ? update(previous) : update;
        if (previous != null && previous.actionId !== next?.actionId) {
          set(releaseSeatsAtom, previous.actionId);
        }
        set(current, next);
      },
    );
  },
);

/** Whether the composer's review panel is expanded for one conversation. */
export const approvalPanelOpenFamily: Family<boolean> = atomFamily((_conversationId: string) =>
  atom(false),
);

/** A mode the reader picked for a conversation, compared by identity. */
export type ApprovalPick = {
  conversationId: string;
  mode: CodeApprovalMode;
  generationCreatedAt?: number;
};

/** What this view knows about the mode of a run it attached to, or its reader's own pick since.
 *  `savedAt` is absent while the pick's save is in flight. */
export type RunApproval =
  | { createdAt: number; mode: CodeApprovalMode }
  | { pick: ApprovalPick; savedAt?: number };

/**
 * The code approval mode of the run a view attached to, per conversation. Only an attached run
 * needs one: a turn this view sends runs under the mode it already shows. A pick replaces the
 * entry, so the conversation's own mode is shown again.
 */
export const runApprovalFamily: Family<RunApproval | null> = atomFamily((_conversationId: string) =>
  atom<RunApproval | null>(null),
);

/** The mode the attached live run is deciding its gated calls under, while that run is live. */
export const liveApprovalModeFamily: Family<
  CodeApprovalMode | undefined,
  Atom<CodeApprovalMode | undefined>
> = atomFamily((conversationId: string) =>
  atom((get) => {
    const run = get(runApprovalFamily(conversationId));
    if (run == null || 'pick' in run) return undefined;
    return run.createdAt === get(activeGenerationCreatedAtByConvoId(conversationId))
      ? run.mode
      : undefined;
  }),
);

/** Marks a pick's save as settled, unless a later pick replaced it. */
export const settleApprovalPickAtom: WritableAtom<null, [ApprovalPick], void> = atom(
  null,
  (get, set, pick) => {
    const entry = runApprovalFamily(pick.conversationId);
    const current = get(entry);
    if (current == null || !('pick' in current) || current.pick !== pick) return;
    set(entry, { pick, savedAt: Date.now() });
  },
);

/** Records what a status asked for at `askedAt` said about a run. A pick stands unless the status
 *  was asked for after the pick's save settled: any earlier one may have missed it. */
export const attachRunApprovalAtom: WritableAtom<
  null,
  [{ conversationId: string; createdAt: number; mode?: CodeApprovalMode; askedAt?: number }],
  void
> = atom(null, (get, set, { conversationId, createdAt, mode, askedAt }) => {
  const entry = runApprovalFamily(conversationId);
  const current = get(entry);
  const missed =
    current != null &&
    'pick' in current &&
    (current.pick.generationCreatedAt == null || createdAt <= current.pick.generationCreatedAt) &&
    (askedAt == null || current.savedAt == null || askedAt <= current.savedAt);
  if (missed) return;
  set(entry, mode == null ? null : { createdAt, mode });
});

/**
 * True while the composer's review panel is open on this tool-approval action.
 * The panel then owns the decisions and the batch submit, and it overlays the
 * tail of the thread where the live approval card sits, so the thread card
 * steps back to a record of the request until the panel is collapsed.
 * Without a conversation there is no composer, so nothing is presented there.
 */
export function useComposerPresentsApproval(
  conversationId: string | null | undefined,
  actionId: string,
): boolean {
  const key = conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(key));
  const open = useAtomValue(approvalPanelOpenFamily(key));
  return (
    conversationId != null &&
    open &&
    pendingAction?.actionId === actionId &&
    pendingAction.payload.type === 'tool_approval'
  );
}

/** What a card asks to start later turns with: a chat that follows something, or a schedule. */
export interface AutomationRequest {
  subscribe?: SubscribeRequest;
  schedule?: ScheduleRequest;
}

/** A server that names no agent offers no tool access with the yes. */
export const asksForTools = ({ subscribe, schedule }: AutomationRequest): boolean =>
  (subscribe ?? schedule)?.agentId != null;

/** Whether a pending tool approval asks for tool access on any call. Such stops stay on today's
 *  collapsible review panel instead of the direct one-click cards. */
export function hasToolChoice(
  pendingAction: Pick<Agents.PendingAction, 'payload'> | null | undefined,
): boolean {
  if (pendingAction?.payload.type !== 'tool_approval') return false;
  return buildApprovalPreviews(pendingAction.payload.action_requests).some(asksForTools);
}

/** What a host needs to ask for the yes, and with which tools. */
export interface FollowChoiceProps extends AutomationRequest {
  agent?: string;
  /** The decision taken so far, and the tool access taken with a yes. */
  active: Agents.ToolApprovalDecisionType | null;
  access?: FollowAccess;
  allowed: readonly Agents.ToolApprovalDecisionType[];
  disabled: boolean;
  onDecide: (decision: Agents.ToolApprovalDecisionType | null, access?: FollowAccess) => void;
  /** Whether the access view has been read, so "Always allow" waits for it. */
  onReady?: (ready: boolean) => void;
}

/** Fields the ordinary chat resume sends so the server can rebuild the paused agent. */
export interface ApprovalResumeFields {
  conversationId: string;
  /** Exact paused generation, when the client has observed it. */
  generationCreatedAt?: number;
  resumeCodeApprovalMode?: CodeApprovalMode;
  endpoint?: string | null;
  endpointType?: string | null;
  agent_id?: string | null;
  model?: string | null;
  spec?: string | null;
  promptPrefix?: string | null;
  ephemeralAgent?: TEphemeralAgent | null;
}

export type ApprovalResumeCallbacks = {
  onSuccess: () => void;
  onError: (error: unknown) => void;
};

/**
 * Ordinary chat I/O for a tool approval or an ask answer: the conversation fields, the resume
 * request, and the thread an ask answer patches locally. Absent when this view has no live
 * conversation. An explicit resume transport still wins over this host.
 *
 * This is not a member of the steer or stream hosts. Those providers throw when they are
 * missing, and this hook also runs from the composer, a response review, and shared renders,
 * where it must stay inert instead of throwing.
 */
export interface ApprovalResumeHost {
  /** Resume fields for the active conversation, or null when there is nothing to resume. */
  readFields: () => ApprovalResumeFields | null;
  submitToolApproval: (
    body: ApprovalResumeFields & {
      actionId: string;
      decisions: Agents.ToolApprovalResolution[];
    },
    callbacks: ApprovalResumeCallbacks,
  ) => void;
  submitAskAnswer: (
    body: ApprovalResumeFields & {
      actionId: string;
      answer?: string;
      answers?: Record<string, string>;
    },
    callbacks: ApprovalResumeCallbacks,
  ) => void;
  /** Answers what tools asked, by waiting call. Without it, such a question cannot be answered. */
  submitToolInputs?: (
    body: ApprovalResumeFields & {
      actionId: string;
      inputs: Record<string, ToolInputAnswer>;
    },
    callbacks: ApprovalResumeCallbacks,
  ) => void;
  /** An answer failed after its chat was left. It is still there to be sent again. */
  onUnsent?: (conversationId: string) => void;
  /** The thread the ordinary transport may patch after an ask answer. */
  readMessages: () => {
    messages: TMessage[];
    setMessages: (messages: TMessage[]) => void;
  } | null;
}

const ApprovalResumeHostContext = createContext<ApprovalResumeHost | null>(null);

export function ApprovalResumeHostProvider({
  host,
  children,
}: {
  host: ApprovalResumeHost | null;
  children?: ReactNode;
}): ReactNode {
  return createElement(ApprovalResumeHostContext.Provider, { value: host }, children);
}

export function useApprovalResumeHost(): ApprovalResumeHost | null {
  return useContext(ApprovalResumeHostContext);
}
