import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { ViolationTypes } from 'librechat-data-provider';
import type { Agents, ToolInputAnswer } from 'librechat-data-provider';
import type { Context, ReactNode } from 'react';
import type { ApprovalResumeHost } from '../../react/approval';
import type { AskAnswerStatus } from '../../react/parts/ask';
import type { RequestDraft } from './kept';
import {
  collectToolInputs,
  releaseToolInputs,
  keepSentToolInputs,
  keepAnswerRefusal,
} from '../../react/parts/inputs';
import { approvalTextAtom, fieldAnswerAtom, takePauseCardText } from '../../react/parts/unsent';
import { pendingApprovalActionFamily, useApprovalResumeHost } from '../../react/approval';
import { heldActionsAtom, shownAsksAtom, releaseSeatsAtom } from '../../react/seats';
import { dropStop, failStop, isCurrent, keepStop, keptStopsAtom } from './kept';
import { resolveAskUserQuestionPart } from '../../core/parts/questions';
import { isServerNotReadyError } from '../../core/resumable/start';
import { askSubmitStatusAtom } from '../../react/parts/ask';
import { markApproval } from '../../core/pending';
import { own } from '../../core/parts/inputs';

export interface ResumeSubmitTransport {
  /** The page explains rejected answers and decisions itself, including whether another try is safe. */
  reportsFailure?: boolean;
  submitToolApproval: (
    actionId: string,
    decisions: Agents.ToolApprovalResolution[],
  ) => Promise<void>;
  submitAskAnswer: (actionId: string, resolution: string | Record<string, string>) => Promise<void>;
  /** The questions of tools that wait, and where their answers go. Without it they are only shown. */
  toolInputs?: {
    payload: Agents.ToolInputInterruptPayload;
    submit: (actionId: string, inputs: Record<string, ToolInputAnswer>) => Promise<void>;
  };
}

/** Host-owned I/O; the shared hook owns selected payloads, submission locks and status. */
export const ResumeSubmitContext: Context<ResumeSubmitTransport | null> =
  createContext<ResumeSubmitTransport | null>(null);

/** Shared read/write for the ask-answer submit status. */
export function useAskSubmitStatus(): {
  getAskStatus: (actionId: string) => AskAnswerStatus;
  setAskStatus: (actionId: string, status: AskAnswerStatus) => void;
} {
  const [statusMap, setStatusMap] = useAtom(askSubmitStatusAtom);
  const getAskStatus = useCallback(
    (actionId: string): AskAnswerStatus => own(statusMap, actionId) ?? 'idle',
    [statusMap],
  );
  const setAskStatus = useCallback(
    (actionId: string, status: AskAnswerStatus) =>
      setStatusMap((prev) => ({ ...prev, [actionId]: status })),
    [setStatusMap],
  );
  return { getAskStatus, setAskStatus };
}

interface ApprovalContextValue {
  /**
   * Bumped whenever registrations or decisions change. Decisions live in refs
   * (synchronous reads), so this is what makes the context value a NEW reference
   * on each change; without it, consumers never re-render and never re-read
   * `isReady`/`getLeadToolCallId` after an update.
   */
  version: number;
  /** Record (or clear) a card's decision for its tool_call within an action. */
  setDecision: (
    actionId: string,
    toolCallId: string,
    decision: Agents.ToolApprovalResolution | null,
  ) => void;
  /** Current decision a card holds, if any (drives selected-state styling). */
  getDecision: (actionId: string, toolCallId: string) => Agents.ToolApprovalResolution | undefined;
  /** Shared form state for duplicated timeline/composer review surfaces. */
  getDecisionDraft: (actionId: string, toolCallId: string) => ToolApprovalDecisionDraft | undefined;
  /** Replace a tool call's shared form state and notify every rendered surface. */
  setDecisionDraft: (
    actionId: string,
    toolCallId: string,
    draft: ToolApprovalDecisionDraft,
  ) => void;
  /** What is typed on a card that one press decides. It is no decision before that press, so it is
   *  kept apart from the state of the cards that record one with every key. */
  getRequestDraft: (actionId: string, toolCallId: string) => Partial<RequestDraft> | undefined;
  /** Changes what is given and leaves the rest. */
  setRequestDraft: (actionId: string, toolCallId: string, updates: Partial<RequestDraft>) => void;
  /** Every recorded decision for an action, in registration order (the submit batch). */
  getDecisions: (actionId: string) => Agents.ToolApprovalResolution[];
  /** Declare that a tool_call belongs to an action so submit can require all. */
  registerToolCall: (actionId: string, toolCallId: string) => void;
  /** Drop a tool_call's registration when its card unmounts, so a resolved/removed
   *  card can't keep `isReady` false and wedge the batch submit. */
  unregisterToolCall: (actionId: string, toolCallId: string) => void;
  /** The first-registered tool_call for an action: the single card that owns
   *  the batch submit button (avoids N buttons across sibling cards). */
  getLeadToolCallId: (actionId: string) => string | undefined;
  /** Number of tool calls paused under an action (for a "1 of N" label). */
  getRegisteredCount: (actionId: string) => number;
  /** True once every registered tool_call in the action has a decision. */
  isReady: (actionId: string) => boolean;
  /** Lifecycle status for an action (so cards can disable / show messages). */
  getStatus: (actionId: string) => AskAnswerStatus;
  /** Set an action's submission status (driven by the cards' submit via `useResumeSubmit`). */
  setStatus: (actionId: string, status: AskAnswerStatus) => void;
  /** Atomically claim submission for an action across every rendered review surface. */
  beginToolSubmission: (actionId: string) => boolean;
  /** Release a claimed action after a retryable submission failure. */
  endToolSubmission: (actionId: string) => void;
  /** Restore a free-form question answer after transient phase-slice remounts. */
  getAskAnswerDraft: (actionId: string) => string;
  /** Retain a free-form question answer for this response message's lifetime. */
  setAskAnswerDraft: (actionId: string, answer: string) => void;
}

const ApprovalContext = createContext<ApprovalContextValue | null>(null);

export interface ToolApprovalDecisionDraft {
  active: Agents.ToolApprovalDecisionType | null;
  /** With `active === 'approve'`: also approve this tool for the rest of the conversation. */
  allowAlways?: boolean;
  /** With `active === 'approve'` on a follow: what its turns may use. */
  access?: Agents.ToolApprovalResolution['access'];
  editText: string;
  responseText: string;
  reason: string;
}

/** Cards call this; outside a provider it degrades to inert no-ops so a tool
 *  call without an active approval never crashes. */
export const useApprovalContext = (): ApprovalContextValue => {
  const ctx = useContext(ApprovalContext);
  return ctx ?? FALLBACK;
};

const FALLBACK: ApprovalContextValue = {
  version: 0,
  setDecision: () => undefined,
  getDecision: () => undefined,
  getDecisionDraft: () => undefined,
  setDecisionDraft: () => undefined,
  getRequestDraft: () => undefined,
  setRequestDraft: () => undefined,
  getDecisions: () => [],
  registerToolCall: () => undefined,
  unregisterToolCall: () => undefined,
  getLeadToolCallId: () => undefined,
  getRegisteredCount: () => 0,
  isReady: () => false,
  getStatus: () => 'idle',
  setStatus: () => undefined,
  beginToolSubmission: () => false,
  endToolSubmission: () => undefined,
  getAskAnswerDraft: () => '',
  setAskAnswerDraft: () => undefined,
};

/** Where a failed submission leaves its action. The review of a background response names its
 *  code `error`, the chat's resume route `code`. */
const getFailedStatus = (error: unknown): 'expired' | 'balance' | 'unavailable' | 'error' => {
  if (isServerNotReadyError(error)) return 'unavailable';
  const response = (
    error as
      | { response?: { status?: number; data?: { code?: string; error?: string } } }
      | undefined
  )?.response;
  if (response?.status === 409) return 'expired';
  const code = response?.data?.code ?? response?.data?.error;
  return code === ViolationTypes.TOKEN_BALANCE ? 'balance' : 'error';
};

/**
 * Coordinates human-in-the-loop decisions for a single response message.
 *
 * An action may pause multiple tool calls (same `actionId`); each `ToolApproval`
 * card registers its `tool_call_id` and records a decision here, and the lead card
 * submits ONCE with the full `decisions[]` covering every paused call (the server
 * rejects a partial batch).
 *
 * Intentionally pure state. It does not read chat context, the agent store, or
 * React Query. Message content renders in places without those providers (shared
 * views, exports, tests), so the provider must be safe to mount anywhere. The
 * context-dependent submit lives in {@link useResumeSubmit}, which the cards call,
 * and which chooses the ordinary chat transport or an explicitly supplied host transport.
 */
export default function ApprovalProvider({
  children,
  pendingAction,
}: {
  children: ReactNode;
  pendingAction?: Pick<Agents.PendingAction, 'actionId' | 'payload'> | null;
}): ReactNode {
  /** Content slices keep their historical local provider so exported/read-only
   *  renderers remain self-contained. Inside a live chat, reuse the provider
   *  spanning messages and composer instead of shadowing its decisions. */
  const parent = useContext(ApprovalContext);
  if (parent != null) {
    return <>{children}</>;
  }
  return <ApprovalStateProvider pendingAction={pendingAction}>{children}</ApprovalStateProvider>;
}

function ApprovalStateProvider({
  children,
  pendingAction,
}: {
  children: ReactNode;
  pendingAction?: Pick<Agents.PendingAction, 'actionId' | 'payload'> | null;
}) {
  /** actionId → (tool_call_id → resolution). Mutable refs so reads are
   *  synchronous for `isReady`/submit; `version` is threaded into the context
   *  value so each bump produces a new value reference and consumers re-render
   *  (the callbacks alone are referentially stable, so without it a bump would
   *  never propagate past the memoized value). */
  const decisionsRef = useRef(new Map<string, Map<string, Agents.ToolApprovalResolution>>());
  const decisionDraftsRef = useRef(new Map<string, Map<string, ToolApprovalDecisionDraft>>());
  const fieldsRef = useRef(new Map<string, Map<string, RequestDraft['field']>>());
  const registeredRef = useRef(new Map<string, Map<string, number>>());
  /** Server-owned batch membership. Unlike card registrations, this survives
   *  folding, virtualization, late tool parts, and a second composer surface. */
  const authoritativeRef = useRef(new Map<string, string[]>());
  const authoritativeActionIdRef = useRef<string | null>(null);
  const askAnswerDraftsRef = useRef(new Map<string, string>());
  const submittingToolActionIdsRef = useRef(new Set<string>());
  const [version, bump] = useState(0);
  const rerender = useCallback(() => bump((v) => v + 1), []);
  const [statusByAction, setStatusByAction] = useState<Record<string, AskAnswerStatus>>({});
  const store = useStore();
  const kept = useAtomValue(keptStopsAtom)[pendingAction?.actionId ?? ''];

  useEffect(() => {
    if (pendingAction?.payload.type !== 'tool_approval') {
      authoritativeRef.current.clear();
      authoritativeActionIdRef.current = null;
      rerender();
      return;
    }
    const { actionId } = pendingAction;
    const nextIds = Array.from(
      new Set(pendingAction.payload.action_requests.map((request) => request.tool_call_id)),
    );
    if (authoritativeActionIdRef.current !== actionId) {
      decisionsRef.current.clear();
      decisionDraftsRef.current.clear();
      fieldsRef.current.clear();
      registeredRef.current.clear();
      authoritativeRef.current.clear();
      submittingToolActionIdsRef.current.clear();
      setStatusByAction({});
    }
    authoritativeActionIdRef.current = actionId;
    authoritativeRef.current.set(actionId, nextIds);
    rerender();
  }, [pendingAction, rerender]);

  /** An answer that was on its way when its chat was left: what was decided is here again, and so is
   *  how it went, also if that is only known after the return. */
  useEffect(() => {
    const actionId = authoritativeActionIdRef.current;
    if (kept == null || actionId == null || actionId !== pendingAction?.actionId) return;
    decisionsRef.current.set(actionId, kept.decisions);
    fieldsRef.current.set(actionId, kept.fields);
    setStatusByAction((prev) => ({ ...prev, [actionId]: kept.status }));
    if (kept.status === 'submitting') {
      submittingToolActionIdsRef.current.add(actionId);
      return;
    }
    if (kept.status === 'expired') {
      submittingToolActionIdsRef.current.add(actionId);
    } else {
      submittingToolActionIdsRef.current.delete(actionId);
    }
    dropStop(store, actionId);
  }, [kept, pendingAction, store]);

  const registerToolCall = useCallback(
    (actionId: string, toolCallId: string) => {
      const counts = registeredRef.current.get(actionId) ?? new Map<string, number>();
      counts.set(toolCallId, (counts.get(toolCallId) ?? 0) + 1);
      registeredRef.current.set(actionId, counts);
      /** A newly-registered call shifts the lead / "of N" count for sibling
       *  cards, so re-render so they reflect it. */
      rerender();
    },
    [rerender],
  );

  const unregisterToolCall = useCallback(
    (actionId: string, toolCallId: string) => {
      const counts = registeredRef.current.get(actionId);
      const count = counts?.get(toolCallId);
      if (!counts || count == null) {
        return;
      }
      if (count > 1) {
        counts.set(toolCallId, count - 1);
      } else {
        counts.delete(toolCallId);
      }
      if (counts.size === 0) {
        registeredRef.current.delete(actionId);
      }
      /** Keep the decision for the provider's message-scoped lifetime. A
       *  phase label can resolve while an approval card is visible, moving
       *  that card through a nested phase segment; its transient unmount must
       *  not erase the user's selection. Unregistered decisions are excluded
       *  from submit/readiness and disappear with this provider. */
      rerender();
    },
    [rerender],
  );

  const getLeadToolCallId = useCallback(
    (actionId: string) =>
      authoritativeRef.current.get(actionId)?.[0] ??
      registeredRef.current.get(actionId)?.keys().next().value,
    [],
  );

  const getRegisteredCount = useCallback(
    (actionId: string) =>
      authoritativeRef.current.get(actionId)?.length ??
      registeredRef.current.get(actionId)?.size ??
      0,
    [],
  );

  const setDecision = useCallback(
    (actionId: string, toolCallId: string, decision: Agents.ToolApprovalResolution | null) => {
      const map = decisionsRef.current.get(actionId) ?? new Map();
      if (decision == null) {
        map.delete(toolCallId);
      } else {
        map.set(toolCallId, decision);
      }
      decisionsRef.current.set(actionId, map);
      rerender();
    },
    [rerender],
  );

  const getDecision = useCallback(
    (actionId: string, toolCallId: string) => decisionsRef.current.get(actionId)?.get(toolCallId),
    [],
  );

  const getDecisionDraft = useCallback(
    (actionId: string, toolCallId: string) =>
      decisionDraftsRef.current.get(actionId)?.get(toolCallId),
    [],
  );

  const setDecisionDraft = useCallback(
    (actionId: string, toolCallId: string, draft: ToolApprovalDecisionDraft) => {
      const drafts = decisionDraftsRef.current.get(actionId) ?? new Map();
      drafts.set(toolCallId, draft);
      decisionDraftsRef.current.set(actionId, drafts);
      rerender();
    },
    [rerender],
  );

  // Keep the open field with the decision. Its contents always come from the same
  // per-call notes that are restored on reload and recovered on expiry.
  const texts = useAtomValue(approvalTextAtom);
  const getRequestDraft = useCallback(
    (actionId: string, call: string) => ({
      field: fieldsRef.current.get(actionId)?.get(call) ?? null,
      editText: texts[actionId]?.[`${call}:editText`],
      responseText: texts[actionId]?.[`${call}:responseText`],
    }),
    [texts],
  );

  const setRequestDraft = useCallback(
    (actionId: string, call: string, { field, ...words }: Partial<RequestDraft>) => {
      if (field !== undefined) {
        const fields = fieldsRef.current.get(actionId) ?? new Map<string, RequestDraft['field']>();
        fields.set(call, field);
        fieldsRef.current.set(actionId, fields);
        rerender();
      }
      if (words.editText == null && words.responseText == null) return;
      store.set(approvalTextAtom, (all) => {
        const notes = { ...all[actionId] };
        if (words.editText != null) notes[`${call}:editText`] = words.editText;
        if (words.responseText != null) notes[`${call}:responseText`] = words.responseText;
        return { ...all, [actionId]: notes };
      });
      const decisions = decisionsRef.current.get(actionId);
      const decision = decisions?.get(call);
      if (
        decision &&
        !submittingToolActionIdsRef.current.has(actionId) &&
        !isCurrent(decision, words.responseText)
      ) {
        decisions?.delete(call);
      }
    },
    [rerender, store],
  );

  const getDecisions = useCallback((actionId: string) => {
    const required = authoritativeRef.current.get(actionId) ?? [
      ...(registeredRef.current.get(actionId)?.keys() ?? []),
    ];
    const decisions = decisionsRef.current.get(actionId);
    if (required.length === 0 || decisions == null) {
      return [];
    }
    return required.flatMap((toolCallId) => {
      const decision = decisions.get(toolCallId);
      return decision == null ? [] : [decision];
    });
  }, []);

  const isReady = useCallback((actionId: string) => {
    const required = authoritativeRef.current.get(actionId) ?? [
      ...(registeredRef.current.get(actionId)?.keys() ?? []),
    ];
    const decided = decisionsRef.current.get(actionId);
    if (required.length === 0) {
      return false;
    }
    for (const toolCallId of required) {
      if (!decided?.has(toolCallId)) {
        return false;
      }
    }
    return true;
  }, []);

  const getStatus = useCallback(
    (actionId: string): AskAnswerStatus => statusByAction[actionId] ?? 'idle',
    [statusByAction],
  );

  const setStatus = useCallback(
    (actionId: string, status: AskAnswerStatus) => {
      if (status === 'expired' || status === 'submitted') store.set(releaseSeatsAtom, actionId);
      setStatusByAction((prev) => ({ ...prev, [actionId]: status }));
    },
    [store],
  );

  const beginToolSubmission = useCallback(
    (actionId: string): boolean => {
      if (submittingToolActionIdsRef.current.has(actionId)) {
        return false;
      }
      submittingToolActionIdsRef.current.add(actionId);
      const decisions = decisionsRef.current.get(actionId);
      if (decisions != null && store.get(heldActionsAtom).includes(actionId)) {
        const fields = fieldsRef.current.get(actionId) ?? new Map();
        fieldsRef.current.set(actionId, fields);
        keepStop(store, actionId, { decisions, fields, status: 'submitting' });
      }
      return true;
    },
    [store],
  );

  const endToolSubmission = useCallback((actionId: string) => {
    submittingToolActionIdsRef.current.delete(actionId);
  }, []);

  const getAskAnswerDraft = useCallback(
    (actionId: string) => askAnswerDraftsRef.current.get(actionId) ?? '',
    [],
  );

  const setAskAnswerDraft = useCallback(
    (actionId: string, answer: string) => {
      rerender();
      if (answer.length === 0) {
        askAnswerDraftsRef.current.delete(actionId);
        return;
      }
      askAnswerDraftsRef.current.set(actionId, answer);
    },
    [rerender],
  );

  const value = useMemo<ApprovalContextValue>(
    () => ({
      version,
      setDecision,
      getDecision,
      getDecisionDraft,
      setDecisionDraft,
      getRequestDraft,
      setRequestDraft,
      getDecisions,
      registerToolCall,
      unregisterToolCall,
      getLeadToolCallId,
      getRegisteredCount,
      isReady,
      getStatus,
      setStatus,
      beginToolSubmission,
      endToolSubmission,
      getAskAnswerDraft,
      setAskAnswerDraft,
    }),
    [
      version,
      setDecision,
      getDecision,
      getDecisionDraft,
      setDecisionDraft,
      getRequestDraft,
      setRequestDraft,
      getDecisions,
      registerToolCall,
      unregisterToolCall,
      getLeadToolCallId,
      getRegisteredCount,
      isReady,
      getStatus,
      setStatus,
      beginToolSubmission,
      endToolSubmission,
      getAskAnswerDraft,
      setAskAnswerDraft,
    ],
  );

  return <ApprovalContext.Provider value={value}>{children}</ApprovalContext.Provider>;
}

/** A host may reject asynchronously or throw before returning its request promise. */
function submitHost(
  submit: () => Promise<void>,
  callbacks: { onSuccess: () => void; onError: (error: unknown) => void },
): void {
  try {
    void submit().then(callbacks.onSuccess, callbacks.onError);
  } catch (error) {
    callbacks.onError(error);
  }
}

/**
 * Submit hook for the approval cards. The host supplies the resume body's agent fields and
 * fires the resume request. This hook keeps the selected payload, the synchronous lock, and
 * the status.
 *
 * Cards call it from live chat and from views with no chat provider (a subagent tool paused
 * in an isolated activity surface, or a response review). With no host fields, the ordinary
 * transport stays inert. An explicit transport supplies only I/O.
 *
 * Pass `host` when the caller builds the adapter itself (the app hook does, so a composer
 * outside this provider can still resume). A provider host wins when one is present.
 */
export function useResumeSubmit(host: ApprovalResumeHost | null = null): {
  /** Whether this view has any way to resume the run: a resume transport or a resume host. */
  available: boolean;
  submitToolApproval: (actionId: string, opts?: { onSuccess?: () => void }) => void;
  submitAskAnswer: (
    actionId: string,
    resolution: string | Record<string, string>,
    opts?: { onSuccess?: () => void },
  ) => void;
  /** Whether this view can answer what a tool asks. A host may only know approvals. */
  canAnswerTools: boolean;
  /** Sends the replies to a pause's questions once every one of them has a reply. */
  submitToolInputs: (actionId: string) => void;
} {
  const transport = useContext(ResumeSubmitContext);
  const providedHost = useApprovalResumeHost();
  const resumeHost = providedHost ?? host;
  const jotaiStore = useStore();
  const { getDecisions, isReady, setStatus, beginToolSubmission, endToolSubmission } =
    useApprovalContext();
  /** Ask status lives in Jotai so it works from the composer (outside the
   *  provider); tool-approval status stays on the context. */
  const { setAskStatus } = useAskSubmitStatus();

  const submitToolApproval = useCallback(
    (actionId: string, opts?: { onSuccess?: () => void }) => {
      const fields = transport ? null : (resumeHost?.readFields() ?? null);
      const decisions = getDecisions(actionId);
      if ((!transport && !fields) || decisions.length === 0 || !isReady(actionId)) return;
      if (!beginToolSubmission(actionId)) return;
      const field = jotaiStore.get(fieldAnswerAtom);
      const settleField = field?.actionId === actionId ? field.begin() : undefined;
      setStatus(actionId, 'submitting');
      keepAnswerRefusal(jotaiStore, actionId);
      const callbacks = {
        onSuccess: () => {
          setStatus(actionId, 'submitted');
          dropStop(jotaiStore, actionId);
          takePauseCardText(jotaiStore, actionId);
          settleField?.();
          opts?.onSuccess?.();
          if (!fields) return;
          if (resumeHost?.readFields()?.conversationId === fields.conversationId) {
            const thread = resumeHost.readMessages();
            const next = thread && markApproval(thread.messages, actionId, decisions);
            if (next) thread.setMessages(next);
          }
          const pendingAtom = pendingApprovalActionFamily(fields.conversationId);
          if (jotaiStore.get(pendingAtom)?.actionId === actionId) jotaiStore.set(pendingAtom, null);
        },
        onError: (error: unknown) => {
          const failed = getFailedStatus(error);
          if (failed !== 'expired') endToolSubmission(actionId);
          keepAnswerRefusal(jotaiStore, actionId, error, decisions);
          setStatus(actionId, failed);
          if (!failStop(jotaiStore, actionId, failed) || !fields) return;
          if (jotaiStore.get(heldActionsAtom).includes(actionId)) return;
          const waiting = jotaiStore.get(pendingApprovalActionFamily(fields.conversationId));
          /** Over by now, or replaced by another one: there is nothing to come back to. */
          if (waiting?.actionId === actionId) resumeHost?.onUnsent?.(fields.conversationId);
        },
      };
      if (transport) {
        submitHost(() => transport.submitToolApproval(actionId, decisions), callbacks);
      } else if (fields && resumeHost) {
        resumeHost.submitToolApproval({ ...fields, actionId, decisions }, callbacks);
      }
    },
    [
      beginToolSubmission,
      endToolSubmission,
      getDecisions,
      isReady,
      jotaiStore,
      resumeHost,
      setStatus,
      transport,
    ],
  );

  const submitAskAnswer = useCallback(
    (
      actionId: string,
      resolution: string | Record<string, string>,
      opts?: { onSuccess?: () => void },
    ) => {
      const fields = transport ? null : (resumeHost?.readFields() ?? null);
      const isBatch = typeof resolution !== 'string';
      const hasAnswer = isBatch ? Object.keys(resolution).length > 0 : resolution.length > 0;
      if ((!transport && !fields) || !hasAnswer) return;
      // Read the shared Jotai store synchronously: two rendered surfaces must
      // not both enter before React publishes their next render.
      const status = own(jotaiStore.get(askSubmitStatusAtom), actionId);
      if (status === 'submitting' || status === 'submitted' || status === 'expired') return;
      const isShown = () => jotaiStore.get(shownAsksAtom).includes(actionId);
      const wasShown = isShown();
      setAskStatus(actionId, 'submitting');
      keepAnswerRefusal(jotaiStore, actionId);
      const callbacks = {
        onSuccess: () => {
          setAskStatus(actionId, 'submitted');
          takePauseCardText(jotaiStore, actionId);
          if (!transport && resumeHost) {
            // Only the ordinary chat transport owns synthetic timeline question parts.
            const thread = resumeHost.readMessages();
            if (thread) {
              let changed = false;
              const next = thread.messages.map((message) => {
                const resolved = resolveAskUserQuestionPart(message, actionId, resolution);
                if (resolved !== message) changed = true;
                return resolved;
              });
              if (changed) thread.setMessages(next);
            }
          }
          // A failed request must retain the caller's only copy of the answer.
          opts?.onSuccess?.();
        },
        onError: (error: unknown) => {
          const refused = keepAnswerRefusal(jotaiStore, actionId, error);
          const failed = getFailedStatus(error);
          setAskStatus(actionId, transport?.reportsFailure && !refused ? 'idle' : failed);
          if (fields && wasShown && !isShown() && failed !== 'expired')
            resumeHost?.onUnsent?.(fields.conversationId);
        },
      };
      if (transport) {
        submitHost(() => transport.submitAskAnswer(actionId, resolution), callbacks);
      } else if (fields && resumeHost) {
        resumeHost.submitAskAnswer(
          { ...fields, actionId, ...(isBatch ? { answers: resolution } : { answer: resolution }) },
          callbacks,
        );
      }
    },
    [jotaiStore, resumeHost, setAskStatus, transport],
  );

  const hosted = transport?.toolInputs;
  const sendToolInputs = transport ? undefined : resumeHost?.submitToolInputs;
  const submitToolInputs = useCallback(
    (actionId: string) => {
      const fields = hosted ? null : (resumeHost?.readFields() ?? null);
      if (!hosted && (!sendToolInputs || !fields)) return;
      const status = own(jotaiStore.get(askSubmitStatusAtom), actionId);
      if (status === 'submitting' || status === 'submitted' || status === 'expired') return;
      const pendingAtom = fields && pendingApprovalActionFamily(fields.conversationId);
      const pending = pendingAtom && jotaiStore.get(pendingAtom);
      const payload = pending?.actionId === actionId ? pending.payload : hosted?.payload;
      if (payload?.type !== 'tool_input') {
        setAskStatus(actionId, 'expired');
        return;
      }
      const inputs = collectToolInputs(jotaiStore, actionId, payload);
      if (!inputs) return;
      setAskStatus(actionId, 'submitting');
      keepAnswerRefusal(jotaiStore, actionId);
      const callbacks = {
        onSuccess: () => {
          setAskStatus(actionId, 'submitted');
          keepSentToolInputs(jotaiStore, actionId, payload, inputs, pending?.responseMessageId);
          releaseToolInputs(jotaiStore, actionId);
          if (pendingAtom && jotaiStore.get(pendingAtom)?.actionId === actionId) {
            jotaiStore.set(pendingAtom, null);
          }
        },
        onError: (error: unknown) => {
          releaseToolInputs(jotaiStore, actionId, true);
          keepAnswerRefusal(jotaiStore, actionId, error);
          setAskStatus(actionId, getFailedStatus(error));
        },
      };
      if (hosted) submitHost(() => hosted.submit(actionId, inputs), callbacks);
      else if (fields) sendToolInputs?.({ ...fields, actionId, inputs }, callbacks);
    },
    [hosted, jotaiStore, resumeHost, sendToolInputs, setAskStatus],
  );

  return {
    available: transport != null || resumeHost != null,
    submitToolApproval,
    submitAskAnswer,
    canAnswerTools: hosted != null || sendToolInputs != null,
    submitToolInputs,
  };
}
