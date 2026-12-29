import { useCallback, useMemo } from 'react';
import { ErrorTypes } from 'librechat-data-provider';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Agents, ToolInputAnswer, ToolInputReply } from 'librechat-data-provider';
import type { PrimitiveAtom, useStore } from 'jotai';
import type { FieldDraft } from '../../core/parts/inputs';
import type { IsAnswered } from '../../core/steer/pause';
import type { ErrorPayload } from '../../core/errors';
import { own, readAnswer } from '../../core/parts/inputs';
import { readString } from '../../core/errors';

/** One question of a tool while the reader works on it. */
export interface QuestionDraft {
  values?: Record<string, FieldDraft>;
  /** The page of a link was opened from here. */
  opened?: true;
  /** Given, and sent once every question of the pause has one. */
  reply?: ToolInputReply;
}

const NONE: QuestionDraft = {};

const getDraftKey = (toolCallId: string, question: string): string => `${toolCallId}\n${question}`;

/**
 * What the reader filled in for the open questions of tools, by action and question. Kept outside
 * the cards, which leave the page when their row folds or scrolls away, and only in memory.
 */
export const toolInputDraftsAtom: PrimitiveAtom<Record<string, Record<string, QuestionDraft>>> =
  atom<Record<string, Record<string, QuestionDraft>>>({});

export function useQuestionDraft(
  actionId: string,
  toolCallId: string,
  question: string,
): [QuestionDraft, (change: Partial<QuestionDraft>) => void] {
  const key = getDraftKey(toolCallId, question);
  const draft = own(own(useAtomValue(toolInputDraftsAtom), actionId), key) ?? NONE;
  const setDrafts = useSetAtom(toolInputDraftsAtom);
  const update = useCallback(
    (change: Partial<QuestionDraft>) =>
      setDrafts((drafts) => {
        const existing = own(drafts, actionId);
        return {
          ...drafts,
          [actionId]: {
            ...existing,
            [key]: { ...own(existing, key), ...change },
          },
        };
      }),
    [actionId, key, setDrafts],
  );
  return [draft, update];
}

/** One answer for each waiting call, once the reader has replied to every question of the pause. */
export function collectToolInputs(
  store: ReturnType<typeof useStore>,
  actionId: string,
  { requests }: Agents.ToolInputInterruptPayload,
): Record<string, ToolInputAnswer> | undefined {
  const drafts = own(store.get(toolInputDraftsAtom), actionId) ?? {};
  const answers: [string, ToolInputAnswer][] = [];
  for (const { tool_call_id, request } of requests) {
    const replies = request.questions.map(({ key }) => [
      key,
      own(drafts, getDraftKey(tool_call_id, key))?.reply,
    ]);
    const answer = readAnswer(request, Object.fromEntries(replies));
    if (!answer) return undefined;
    answers.push([tool_call_id, answer]);
  }
  return Object.fromEntries(answers);
}

interface SentToolInputs {
  /** The reply that paused, and the call that started the subagent whose tools asked. */
  messageId?: string;
  startedBy?: string;
  records: Record<string, Agents.ToolInputRecord>;
}

/** The questions answered from here, by action. */
const sentToolInputsAtom: PrimitiveAtom<Record<string, SentToolInputs>> = atom<
  Record<string, SentToolInputs>
>({});

export function keepSentToolInputs(
  store: ReturnType<typeof useStore>,
  actionId: string,
  { requests, subagent }: Agents.ToolInputInterruptPayload,
  answers: Record<string, ToolInputAnswer>,
  messageId?: string,
): void {
  const records = requests.map(({ tool_call_id, request }) => [
    tool_call_id,
    { actionId, form: request, answer: own(answers, tool_call_id) },
  ]);
  const entry = {
    messageId,
    startedBy: subagent?.parent_tool_call_id,
    records: Object.fromEntries(records),
  };
  store.set(sentToolInputsAtom, (sent) => ({ ...sent, [actionId]: entry }));
}

/**
 * What the calls that wait in `action` asked before and were answered from here, the oldest first.
 * Providers use the ids of calls again, so only the same subagent of the same reply counts.
 */
export function useSentToolInputs(
  action: Agents.PendingAction | null | undefined,
): (toolCallId: string) => Agents.ToolInputRecord[] {
  const sent = useAtomValue(sentToolInputsAtom);
  return useCallback(
    (toolCallId) => {
      if (!action?.responseMessageId || action.payload.type !== 'tool_input') return [];
      const { actionId, responseMessageId, payload } = action;
      return Object.entries(sent).flatMap(([id, { messageId, startedBy, records }]) =>
        id !== actionId &&
        messageId === responseMessageId &&
        startedBy === payload.subagent?.parent_tool_call_id
          ? (own(records, toolCallId) ?? [])
          : [],
      );
    },
    [action, sent],
  );
}

/** Why the server did not take an answer, by action: what its content protection found. */
const refusedToolInputsAtom: PrimitiveAtom<Record<string, ErrorPayload | undefined>> = atom<
  Record<string, ErrorPayload | undefined>
>({});

/** Keeps the refusal in a failed response, if it is one. Without an error it forgets the last. */
export function keepToolInputRefusal(
  store: ReturnType<typeof useStore>,
  actionId: string,
  error?: unknown,
): void {
  const data = (error as { response?: { data?: ErrorPayload } } | undefined)?.response?.data;
  const code = readString(data, 'error');
  const refused =
    code === ErrorTypes.CONTENT_FILTER_BLOCK || code === 'message_filter_pii_block'
      ? data
      : undefined;
  store.set(refusedToolInputsAtom, (all) => ({ ...all, [actionId]: refused }));
}

export function useToolInputRefusal(actionId: string): ErrorPayload | undefined {
  return own(useAtomValue(refusedToolInputsAtom), actionId);
}

/** Tells whether the questions of an action were answered from here. */
export function useIsAnswered(): IsAnswered {
  const sent = useAtomValue(sentToolInputsAtom);
  return useCallback((actionId) => own(sent, actionId) != null, [sent]);
}

/**
 * The questions of a call with the answers sent from here. The stream rebuilds a call from a copy
 * of its own, which has no answers until the finished reply brings them.
 */
export function useToolInputs(
  inputs: Agents.ToolInputRecord[] | undefined,
  toolCallId: string,
): Agents.ToolInputRecord[] | undefined {
  const sent = useAtomValue(sentToolInputsAtom);
  return useMemo(
    () =>
      inputs?.map((input) => {
        const answer = input.answer ?? own(own(sent, input.actionId)?.records, toolCallId)?.answer;
        return answer === input.answer ? input : { ...input, answer };
      }),
    [inputs, sent, toolCallId],
  );
}

/** Forgets the drafts of an answered pause, or only the replies of one that could not be sent. */
export function releaseToolInputs(
  store: ReturnType<typeof useStore>,
  actionId: string,
  keepValues = false,
): void {
  const all = store.get(toolInputDraftsAtom);
  const drafts = own(all, actionId);
  if (!drafts) return;
  const { [actionId]: _removed, ...others } = all;
  if (!keepValues) {
    store.set(toolInputDraftsAtom, others);
    return;
  }
  const open = Object.entries(drafts).map(([key, draft]) => [key, { ...draft, reply: undefined }]);
  store.set(toolInputDraftsAtom, { ...others, [actionId]: Object.fromEntries(open) });
}
