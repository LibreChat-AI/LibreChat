import { useId, useState, useContext, useEffect, useMemo, useCallback } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { cn, Button, useLocalize, TextareaAutosize } from '@librechat/client';
import {
  X,
  Check,
  Pencil,
  CheckCheck,
  MessageSquare,
  ShieldQuestion,
  TriangleAlert,
} from 'lucide-react';
import type { ComponentType, KeyboardEvent, ReactNode } from 'react';
import type { TranslationKeys } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';
import type {
  AutomationRequest,
  ApprovalResumeHost,
  FollowChoiceProps,
} from '../../react/approval';
import {
  bindingHash,
  bindingsMatch,
  bindingFromEvent,
  NO_HOST_BINDINGS,
  isReboundSubmitChord,
  resolveComposerKeyDown,
} from '../../core/shortcuts';
import { approvalDescriptionKey, boundApprovalLabel } from '../../core/parts/approval';
import { asksForTools, useComposerPresentsApproval } from '../../react/approval';
import { useOptionalChatSurface } from '../../react/subagents/surface';
import { forceResize, insertTextAtCursor } from '../../core/textarea';
import { useApprovalContext, useResumeSubmit } from './context';
import { approvalTextAtom } from '../../react/parts/unsent';
import { ChatContext } from '../../react/chat/context';
import { heldActionsAtom } from '../../react/seats';
import { useSubmitFailure } from './failure';
import AutoHeight from '../parts/AutoHeight';

/**
 * The resume route rejects an `edit` whose `editedArguments` isn't a plain object
 * (`findIncompleteDecisions`), so mirror that here — `JSON.parse` alone also accepts
 * `null`/arrays/primitives, which would enable Submit for a value that can only 400.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type DecisionType = Agents.ToolApprovalDecisionType;

const DECISION_ICON: Record<DecisionType, ComponentType<{ className?: string }>> = {
  approve: Check,
  reject: X,
  edit: Pencil,
  respond: MessageSquare,
};

const DECISION_LABEL: Record<DecisionType, TranslationKeys> = {
  approve: 'com_ui_approve',
  reject: 'com_ui_reject',
  edit: 'com_ui_edit',
  respond: 'com_ui_respond',
};

/** Pretty-print tool args as JSON for the `edit` textarea seed. */
function seedArgs(args: string | Record<string, unknown> | undefined): string {
  if (args == null) {
    return '{}';
  }
  if (typeof args === 'string') {
    try {
      return JSON.stringify(JSON.parse(args), null, 2);
    } catch {
      return args;
    }
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return '{}';
  }
}

/**
 * Renders approve / reject / edit / respond controls for a paused tool call,
 * scoped to the decisions the server allows. Records its decision in the
 * batch {@link useApprovalContext}; the lead card additionally renders the
 * single submit button covering every paused call in the action. While the
 * composer's review panel is open on the same action, a thread card renders
 * only the record of the request: the panel owns the decisions and the submit,
 * and it overlays the tail of the thread where this card sits.
 */
export default function ToolApproval({
  approval,
  toolCallId,
  args,
  surface = 'thread',
  framed = surface === 'composer',
  resumeHost = null,
  agent,
  subscribe,
  schedule,
  renderFollowChoice,
}: AutomationRequest & {
  approval: NonNullable<Agents.ToolCall['approval']>;
  toolCallId: string;
  args: string | Record<string, unknown> | undefined;
  /** The composer panel owns one batch submit; thread cards keep the lead button. */
  surface?: 'thread' | 'composer';
  /** A host card (`ApprovalCard`) frames the call and says its description, so this draws the
   *  decision alone. The composer panel always frames it. */
  framed?: boolean;
  /** How this view resumes the run. A transport or an `ApprovalResumeHostProvider` above wins. */
  resumeHost?: ApprovalResumeHost | null;
  /** The agent that asks for a new automation. */
  agent?: string;
  /** See `MessagePartsHost.renderFollowChoice`. */
  renderFollowChoice?: (props: FollowChoiceProps) => ReactNode;
}): ReactNode {
  const localize = useLocalize();
  const invalidJsonId = useId();
  const allowAlwaysHintId = useId();
  const { actionId, description } = approval;
  /** A stored approval can lack the decision list. The hooks below still run on an empty one, and
   *  the card renders nothing for it rather than crashing the message. */
  const hasDecisions = Array.isArray(approval.allowed_decisions);
  const allowedDecisions = hasDecisions ? approval.allowed_decisions : [];
  const rememberScope = approval.remember_scope;
  const rememberUnavailable = approval.remember_unavailable;
  const unavailableLabels: Record<NonNullable<typeof rememberUnavailable>, TranslationKeys> = {
    connection: 'com_ui_tool_approval_connection_unavailable',
    disabled: 'com_ui_tool_approval_remember_disabled',
    storage: 'com_ui_tool_approval_storage_unavailable',
    background: 'com_ui_tool_approval_background_unavailable',
  };
  const conversationId = useContext(ChatContext)?.conversation?.conversationId;
  const composerPresents = useComposerPresentsApproval(conversationId, actionId);
  const deferToComposer = surface === 'thread' && composerPresents;
  const isFollow = renderFollowChoice != null && asksForTools({ subscribe, schedule });
  const canAllowAlways = approval.allow_always === true && allowedDecisions.includes('approve');
  const [unreadyFor, setUnreadyFor] = useState<string | null>(null);
  const readyKey = `${actionId}:${toolCallId}`;
  const accessReady = !isFollow || unreadyFor !== readyKey;
  const onAccessReady = useCallback(
    (ready: boolean) => setUnreadyFor(ready ? null : readyKey),
    [readyKey],
  );
  const {
    registerToolCall,
    unregisterToolCall,
    setDecision,
    getDecision,
    getDecisionDraft,
    setDecisionDraft,
    isReady,
    getStatus,
    getLeadToolCallId,
    getRegisteredCount,
  } = useApprovalContext();
  const { available, submitToolApproval } = useResumeSubmit(resumeHost);
  const chatSurface = useOptionalChatSurface();
  const enterToSend = chatSurface?.enterToSend ?? false;
  const { shortcutsEnabled, submitOverride, yieldedChords } =
    chatSurface?.composerBindings ?? NO_HOST_BINDINGS;

  const retainedDecision = getDecision(actionId, toolCallId);
  const initialDecision =
    retainedDecision != null && allowedDecisions.includes(retainedDecision.decision)
      ? retainedDecision
      : undefined;
  const initialEditText =
    initialDecision?.decision === 'edit'
      ? (JSON.stringify(initialDecision.editedArguments, null, 2) ?? '{}')
      : seedArgs(args);
  const [texts, setApprovalText] = useAtom(approvalTextAtom);
  const notes = texts[actionId];
  const decisionDraft = getDecisionDraft(actionId, toolCallId) ?? {
    active: initialDecision?.decision ?? null,
    allowAlways: canAllowAlways && initialDecision?.scope === 'session',
    access: initialDecision?.access,
    editText: notes?.[`${toolCallId}:editText`] ?? initialEditText,
    responseText:
      notes?.[`${toolCallId}:responseText`] ??
      (initialDecision?.decision === 'respond' ? (initialDecision.responseText ?? '') : ''),
    reason:
      notes?.[`${toolCallId}:reason`] ??
      (initialDecision?.decision === 'reject' ? (initialDecision.reason ?? '') : ''),
  };
  const { active, access, editText, responseText, reason } = decisionDraft;
  const allowAlways = canAllowAlways && active === 'approve' && decisionDraft.allowAlways === true;
  const updateDecisionDraft = (updates: Partial<typeof decisionDraft>) =>
    setDecisionDraft(actionId, toolCallId, { ...decisionDraft, ...updates });
  const typeDecisionText = (field: 'editText' | 'responseText' | 'reason', value: string) => {
    updateDecisionDraft({ [field]: value });
    setApprovalText((texts) => ({
      ...texts,
      [actionId]: { ...texts[actionId], [`${toolCallId}:${field}`]: value },
    }));
  };

  useEffect(() => {
    registerToolCall(actionId, toolCallId);
    // Drop the registration when this card unmounts (e.g. the tool resolved and the
    // card was replaced) so a stale entry can't keep the batch's `isReady` false.
    return () => unregisterToolCall(actionId, toolCallId);
  }, [registerToolCall, unregisterToolCall, actionId, toolCallId]);

  const isHeld = useAtomValue(heldActionsAtom).includes(actionId);
  const status = getStatus(actionId);
  const failure = useSubmitFailure(
    actionId,
    status,
    'com_ui_approval_error',
    'com_ui_approval_refused',
  )?.text;
  /** A view with no way to resume keeps every control disabled and says why, so a decision is
   *  never taken in and dropped. */
  const locked =
    !available || status === 'submitting' || status === 'submitted' || status === 'expired';
  const unavailableId = useId();
  const toggle = framed ? 'outline-tray' : 'outline-toggle';
  const field = framed ? 'field-tray' : 'field';
  const descriptionKey = approvalDescriptionKey(description);
  let safeDescription: string | undefined;
  if (descriptionKey != null) safeDescription = localize(descriptionKey);
  else if (description != null) safeDescription = boundApprovalLabel(description, 1024).label;

  /** Recompute and store this card's decision whenever inputs change. A null
   *  resolution (e.g. invalid edit JSON) clears it so submit stays disabled. */
  useEffect(() => {
    if (locked || deferToComposer || isHeld) {
      return;
    }
    if (active == null) {
      setDecision(actionId, toolCallId, null);
      return;
    }
    if (active === 'approve' && allowAlways && !accessReady) {
      setDecision(actionId, toolCallId, null);
      return;
    }
    /** "Always allow" answers for later calls too, so it changes no tool access. */
    const choice = isFollow && !allowAlways ? { access } : undefined;
    if (active === 'approve' && choice != null && access == null) {
      setDecision(actionId, toolCallId, null);
      return;
    }
    if (active === 'approve') {
      setDecision(actionId, toolCallId, {
        tool_call_id: toolCallId,
        decision: 'approve',
        ...(allowAlways && { scope: 'session' }),
        ...choice,
      });
      return;
    }
    if (active === 'reject') {
      setDecision(actionId, toolCallId, {
        tool_call_id: toolCallId,
        decision: 'reject',
        reason: reason.trim() || undefined,
      });
      return;
    }
    if (active === 'respond') {
      const trimmed = responseText.trim();
      setDecision(
        actionId,
        toolCallId,
        trimmed.length > 0
          ? { tool_call_id: toolCallId, decision: 'respond', responseText: trimmed }
          : null,
      );
      return;
    }
    if (active === 'edit') {
      try {
        const parsed = JSON.parse(editText) as unknown;
        setDecision(
          actionId,
          toolCallId,
          isPlainObject(parsed)
            ? { tool_call_id: toolCallId, decision: 'edit', editedArguments: parsed }
            : null,
        );
      } catch {
        setDecision(actionId, toolCallId, null);
      }
    }
  }, [
    active,
    access,
    isFollow,
    allowAlways,
    accessReady,
    editText,
    responseText,
    reason,
    locked,
    deferToComposer,
    isHeld,
    setDecision,
    actionId,
    toolCallId,
  ]);

  const editIsValid = useMemo(() => {
    if (active !== 'edit') {
      return true;
    }
    try {
      return isPlainObject(JSON.parse(editText));
    } catch {
      return false;
    }
  }, [active, editText]);

  const isLead = getLeadToolCallId(actionId) === toolCallId;
  const count = getRegisteredCount(actionId);
  const ready = isReady(actionId);

  const submitLabel = useMemo(() => {
    if (status === 'submitting') {
      return localize('com_ui_submitting');
    }
    if (count > 1) {
      return localize('com_ui_submit_decisions', { 0: count });
    }
    return localize('com_ui_submit');
  }, [status, count, localize]);

  if (status === 'submitted') {
    return null;
  }

  /** Every card submits the whole batch, the same as the lead card's button,
   *  so a field can submit from any card once every call has a decision. */
  const submitFromField = (repeat: boolean) => {
    if (!repeat && ready && !locked) {
      submitToolApproval(actionId);
    }
  };

  const isComposingKey = (e: KeyboardEvent<HTMLTextAreaElement>) =>
    e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229;

  /** The reason and response fields are prose, so they follow the composer's
   *  Enter table, Enter-to-send included. */
  const handleTextKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const isComposing = isComposingKey(e);
    if (!isComposing && isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      submitFromField(e.repeat);
      return;
    }
    const action = resolveComposerKeyDown(e.nativeEvent, {
      isComposing,
      isSubmitting: false,
      allowSubmitWhileGenerating: false,
      hasDuringRunModifier: false,
      shortcutsEnabled,
      enterToSend,
      submitOverride,
      yieldedChords,
    });
    if (action === 'none') {
      return;
    }
    e.preventDefault();
    if (action === 'newline') {
      insertTextAtCursor(e.currentTarget, '\n');
      forceResize(e.currentTarget);
      return;
    }
    if (action === 'submit') {
      submitFromField(e.repeat);
    }
  };

  /** The edit field holds JSON, where plain Enter is always a newline. The
   *  submit chord is the composer's: Ctrl/Cmd+Enter by default, the rebound
   *  chord when one is set, and none while shortcuts are off or unbound. */
  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(e)) {
      return;
    }
    if (isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      submitFromField(e.repeat);
      return;
    }
    const binding = bindingFromEvent(e.nativeEvent);
    if (binding == null || binding.key !== 'Enter' || yieldedChords.has(bindingHash(binding))) {
      return;
    }
    const isPlainEnter = !binding.ctrl && !binding.meta && !binding.alt && !binding.shift;
    const isSubmitChord =
      submitOverride === undefined
        ? (binding.ctrl || binding.meta) && !binding.shift && !binding.alt
        : !isPlainEnter && bindingsMatch(binding, submitOverride);
    if (!isSubmitChord) {
      return;
    }
    e.preventDefault();
    submitFromField(e.repeat);
  };

  const composer = surface === 'composer';
  /** A framing card says the description beside the call's title, above the preview, so the
   *  decision it hosts is the controls alone. */
  const descriptionNode = !framed && safeDescription != null && safeDescription.length > 0 && (
    <p className="text-text-secondary text-sm">{safeDescription}</p>
  );

  if (!hasDecisions || isHeld) {
    return null;
  }

  if (deferToComposer) {
    return (
      <div
        className="border-border-light bg-surface-primary-alt rounded-theme-surface my-2 flex w-full flex-col gap-2 border p-3"
        data-testid="tool-approval"
        data-tool-call-id={toolCallId}
      >
        {descriptionNode}
        <p className="text-text-secondary flex items-center gap-1.5 text-xs">
          <ShieldQuestion className="size-4 shrink-0" aria-hidden="true" />
          {localize('com_ui_approval_review_in_composer')}
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex w-full flex-col',
        !framed &&
          'border-border-light bg-surface-primary-alt rounded-theme-surface my-2 border p-3',
      )}
      data-testid="tool-approval"
      data-tool-call-id={toolCallId}
    >
      <div className="flex flex-col gap-2">
        {descriptionNode}
        {rememberUnavailable && (
          <p className="text-text-warning text-xs" role="status">
            {localize(unavailableLabels[rememberUnavailable])}
          </p>
        )}
        {rememberScope && (
          <p className="text-text-secondary text-xs">
            {localize(
              rememberScope === 'chat'
                ? 'com_ui_tool_approval_remember_chat'
                : 'com_ui_tool_approval_remember_always',
            )}
          </p>
        )}
        {isFollow &&
          renderFollowChoice?.({
            agent,
            access,
            subscribe,
            schedule,
            disabled: locked,
            allowed: allowedDecisions,
            active: allowAlways ? null : active,
            onDecide: (decision, access) =>
              updateDecisionDraft({ active: decision, access, allowAlways: false }),
            onReady: onAccessReady,
          })}
        <div className="flex flex-wrap gap-1.5 empty:hidden">
          {(isFollow ? [] : allowedDecisions).map((decision) => {
            const Icon = DECISION_ICON[decision];
            const pressed = active === decision && (decision !== 'approve' || !allowAlways);
            return (
              <Button
                key={decision}
                size="compact"
                variant={toggle}
                disabled={locked}
                aria-pressed={pressed}
                aria-describedby={available ? undefined : unavailableId}
                onClick={() =>
                  updateDecisionDraft({ active: pressed ? null : decision, allowAlways: false })
                }
              >
                <Icon className="size-3.5" aria-hidden="true" />
                {localize(DECISION_LABEL[decision])}
              </Button>
            );
          })}
          {canAllowAlways && (
            <Button
              size="compact"
              variant={toggle}
              disabled={locked || !accessReady}
              aria-pressed={allowAlways}
              aria-describedby={allowAlwaysHintId}
              onClick={() =>
                updateDecisionDraft({
                  active: allowAlways ? null : 'approve',
                  allowAlways: !allowAlways,
                })
              }
            >
              <CheckCheck className="size-3.5" aria-hidden="true" />
              {localize('com_ui_approve_always')}
            </Button>
          )}
        </div>
        {canAllowAlways && (
          <p
            id={allowAlwaysHintId}
            className={cn('text-text-secondary text-xs', !allowAlways && 'sr-only')}
          >
            {localize('com_ui_approve_always_hint')}
          </p>
        )}
      </div>

      {/* The field a decision asks for rolls open under the controls, so the card grows without
          a jump. Each field carries the gap above it, so the slot adds none while it is empty. */}
      <AutoHeight>
        {active === 'edit' && (
          /* The arguments are JSON, so the field is set in the code face. The field owns its type
             size, and takes its family from this wrapper. */
          <div className="mt-2 flex flex-col gap-1 font-mono">
            <TextareaAutosize
              value={editText}
              disabled={locked}
              onChange={(e) => typeDecisionText('editText', e.target.value)}
              onKeyDown={handleEditKeyDown}
              minRows={3}
              maxRows={16}
              variant={field}
              className="resize-none"
              aria-label={localize('com_ui_edit')}
              aria-invalid={!editIsValid}
              aria-describedby={editIsValid ? undefined : invalidJsonId}
            />
            {!editIsValid && (
              <span id={invalidJsonId} className="text-text-warning font-sans text-xs">
                {localize('com_ui_invalid_json')}
              </span>
            )}
          </div>
        )}

        {active === 'respond' && (
          <TextareaAutosize
            value={responseText}
            disabled={locked}
            onChange={(e) => typeDecisionText('responseText', e.target.value)}
            onKeyDown={handleTextKeyDown}
            minRows={2}
            maxRows={12}
            placeholder={localize('com_ui_tool_response_placeholder')}
            variant={field}
            className="mt-2 resize-none"
            aria-label={localize('com_ui_respond')}
          />
        )}

        {active === 'reject' && (
          <TextareaAutosize
            value={reason}
            disabled={locked}
            onChange={(e) => typeDecisionText('reason', e.target.value)}
            onKeyDown={handleTextKeyDown}
            minRows={1}
            maxRows={6}
            placeholder={localize('com_ui_reject_reason_placeholder')}
            variant={field}
            className="mt-2 resize-none"
            aria-label={localize('com_ui_reject')}
          />
        )}
      </AutoHeight>

      {!available && (
        <p id={unavailableId} className="text-text-secondary mt-2 text-xs">
          {localize('com_ui_approval_unavailable')}
        </p>
      )}

      {available && !composer && isLead && (
        <div className="mt-3 flex items-center gap-3">
          <Button
            size="compact"
            variant="submit"
            disabled={!ready || locked}
            onClick={() => submitToolApproval(actionId)}
          >
            {submitLabel}
          </Button>
          {failure && (
            <span className="text-text-warning flex items-center text-xs">
              <TriangleAlert className="me-1.5 h-4 w-4" aria-hidden="true" />
              {failure}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
