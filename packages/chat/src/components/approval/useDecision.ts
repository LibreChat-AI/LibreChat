import { useMemo } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalRequestRenderProps } from './reviews';
import type { RequestDraft } from './kept';
import { useApprovalContext, useResumeSubmit } from './context';
import { isAgain, press, release } from './once';
import { readObject, seedArgs } from './args';
import useSettled from './settled';

type Field = NonNullable<RequestDraft['field']>;

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJson(item, b[index]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && sameJson(left[key], right[key]),
    )
  );
}

export type Unavailable = ApprovalRequestRenderProps['approval']['remember_unavailable'];

export interface OneClickDecision {
  allowed: ReadonlySet<Agents.ToolApprovalDecisionType>;
  /** Whether this view has any way to answer. */
  available: boolean;
  /** Nothing can be answered: it was sent, it is too late, or it is not possible from here. */
  locked: boolean;
  /** The card has not stood long enough for a press that decides at once. */
  early: boolean;
  canAlways: boolean;
  /** Why the server does not offer to remember the call, where it says so. */
  unavailable: Unavailable;
  /** What was decided for one of several calls that wait for the others. */
  decided: Agents.ToolApprovalResolution | undefined;
  /** The field that is open in place of the buttons. */
  field: Field | null;
  text: string;
  /** Whether the open field holds something that can be sent. */
  complete: boolean;
  /** The edited text is the command itself and not the arguments around it. */
  isCommand: boolean;
  decide: (decision: 'approve' | 'reject', always?: boolean) => void;
  open: (field: Field) => void;
  /** Closes the field and keeps its text. */
  close: () => void;
  type: (value: string) => void;
  /** Sends what the open field holds. */
  send: () => void;
  undo: () => void;
}

/**
 * Decides one paused call with one press. A single call is sent at once. The server takes the
 * answers to one stop only all together, so of several the last press sends them all, and until
 * then each can be undone.
 */
export default function useDecision({
  approval,
  toolCallId,
  args,
  said,
  runs,
  several,
}: ApprovalRequestRenderProps & {
  /** The call's own sentence, where the card has it as its title. It is no part of what is edited,
   *  and is sent along. */
  said?: string;
  /** The card shows the command alone, so that is what is edited. Any other call is edited as all
   *  of its arguments, as the card shows it. */
  runs: boolean;
  several: boolean;
}): OneClickDecision {
  const { actionId } = approval;
  const { getStatus, getDecision, setDecision, getRequestDraft, setRequestDraft } =
    useApprovalContext();
  const { available, submitToolApproval } = useResumeSubmit();
  const early = !useSettled(actionId);
  const own = `${actionId}:${toolCallId}`;

  const allowed = useMemo(
    () =>
      new Set(Array.isArray(approval.allowed_decisions) ? approval.allowed_decisions : undefined),
    [approval.allowed_decisions],
  );
  const seed = useMemo(() => seedArgs(args), [args]);
  const original = useMemo(() => readObject(seed), [seed]);
  const key = runs && typeof original?.command === 'string' ? 'command' : null;
  const label = said != null && original?.intent === said ? said : undefined;

  const status = getStatus(actionId);
  const locked =
    !available || status === 'submitting' || status === 'submitted' || status === 'expired';
  const draft = getRequestDraft(actionId, toolCallId);
  const decided = several ? getDecision(actionId, toolCallId) : undefined;
  const responseText = draft?.responseText ?? '';
  const field = !decided && draft?.field && allowed.has(draft.field) ? draft.field : null;
  const { intent: _, ...rest } = original ?? {};
  const initial = label == null ? seed : JSON.stringify(rest, null, 2);
  const command = draft?.editText ?? String(original?.command ?? '');
  const shownEdit = key == null ? (draft?.editText ?? initial) : command;
  const edited = key == null ? readObject(shownEdit) : { ...original, command };
  const canAlways = approval.allow_always === true && allowed.has('approve');

  const update = (updates: Partial<RequestDraft>) => setRequestDraft(actionId, toolCallId, updates);

  const record = (resolution: Agents.ToolApprovalResolution) => {
    if (locked || early || isAgain(own)) return;
    press(own, actionId);
    setDecision(actionId, toolCallId, resolution);
    submitToolApproval(actionId);
  };

  const decide: OneClickDecision['decide'] = (decision, always = false) =>
    record({
      tool_call_id: toolCallId,
      decision,
      ...(always && { scope: 'session' as const }),
    });

  let complete = false;
  if (field === 'respond') complete = responseText.trim() !== '';
  if (field === 'edit') complete = edited != null && (key == null || command.trim() !== '');

  const send = () => {
    if (!complete || locked) return;
    if (field === 'respond') {
      record({
        tool_call_id: toolCallId,
        decision: 'respond',
        responseText: responseText.trim(),
      });
      return;
    }
    const sent =
      label != null && edited != null && !('intent' in edited)
        ? { intent: label, ...edited }
        : edited;
    /** Unchanged, it is an approval like any other; changed, the call runs as it now reads. */
    const unchanged = sent != null && original != null && sameJson(sent, original);
    if (allowed.has('approve') && unchanged) {
      record({ tool_call_id: toolCallId, decision: 'approve' });
      return;
    }
    record({ tool_call_id: toolCallId, decision: 'edit', editedArguments: sent ?? {} });
  };

  const open = (next: Field) => {
    if (locked || (several && isAgain(own))) return;
    setDecision(actionId, toolCallId, null);
    update({ field: next });
  };

  const type = (value: string) =>
    update(field === 'edit' ? { editText: value } : { responseText: value });

  const undo = () => {
    if (locked || isAgain(own)) return;
    press(own);
    setDecision(actionId, toolCallId, null);
    update({ field: null });
  };

  const close = () => {
    release(own);
    update({ field: null });
  };

  return {
    allowed,
    available,
    locked,
    early,
    canAlways,
    unavailable: approval.remember_unavailable,
    decided,
    field,
    text: field === 'respond' ? responseText : shownEdit,
    complete,
    isCommand: key != null,
    decide,
    open,
    close,
    type,
    send,
    undo,
  };
}
