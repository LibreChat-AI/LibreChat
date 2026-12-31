import { createContext, useContext, useMemo, useRef } from 'react';
import { atom } from 'jotai';
import { replaceEqualDeep } from '@tanstack/react-query';
import type { TranslationKeys } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import type { Context, ReactNode } from 'react';
import type { PrimitiveAtom } from 'jotai';
import { collectLiveAskToolCallIds } from '../../core/parts/questions';

/**
 * Action ids the user moved into the composer popover. A question starts in the chat card, where
 * it reads in thread order and fits narrow screens; only these ids take over the composer.
 */
export const expandedAskActionsAtom: PrimitiveAtom<string[]> = atom<string[]>([]);

/** Currently highlighted option row (keyboard cursor), or nothing. */
export const askAnswerSelectionAtom: PrimitiveAtom<number | null> = atom<number | null>(null);

/** Checked option rows for a multi-select question. */
export const askAnswerCheckedAtom: PrimitiveAtom<number[]> = atom<number[]>([]);

/** Free-form answers keyed by pending action id. */
export const askAnswerTextAtom: PrimitiveAtom<Record<string, string>> = atom<
  Record<string, string>
>({});

/**
 * Ordinary composer text stashed while the card owns the composer, keyed by
 * pending action id. The conversation rides along because every hand-back is
 * scoped to it: a resume that settles after the user navigated away leaves no
 * one watching the exit, so returning to that conversation is the only
 * remaining chance to give the message back.
 */
export type ReleasedComposerStash = { conversationId: string | null; text: string };
export const releasedComposerTextAtom: PrimitiveAtom<Record<string, ReleasedComposerStash>> = atom<
  Record<string, ReleasedComposerStash>
>({});

/** What the live pause shares with the composer. Omitted outside a live chat. */
export type AskCardMode = {
  popoverVisible: boolean;
  collapsed: boolean;
  expand: () => void;
  liveAsk: { actionId: string } | null;
  checked: number[];
  toggleChecked: (index: number) => void;
  submitOption: (index: number) => void;
  submitAnswer: (values: string[]) => void;
  answerText: string;
  setAnswerText: (value: string) => void;
};

/**
 * Submission lifecycle shared by composer and message-content surfaces. `error`, `balance`
 * (refused because the user's balance is empty) and `unavailable` (nothing could run the agent)
 * leave the action open to another try.
 */
export type AskAnswerStatus =
  | 'idle'
  | 'submitting'
  | 'submitted'
  | 'expired'
  | 'error'
  | 'balance'
  | 'unavailable';

/** What a card says once its submission failed, where `error` is the card's own text for it. */
export function getSubmitFailure(
  status: AskAnswerStatus,
  error: TranslationKeys = 'com_ui_approval_error',
): TranslationKeys | undefined {
  if (status === 'expired') return 'com_ui_approval_expired';
  if (status === 'balance') return 'com_error_token_balance_hidden';
  if (status === 'unavailable') return 'com_ui_approval_not_sent';
  return status === 'error' ? error : undefined;
}
export const askSubmitStatusAtom: PrimitiveAtom<Record<string, AskAnswerStatus>> = atom<
  Record<string, AskAnswerStatus>
>({});

/** Live ask pauses already on screen, keyed the way the progress card matches a call. */
export type LiveAskPauses = {
  ids: string[];
  hasUnattributed: boolean;
};

/** What a card submits, and the free-form draft it restores after a remount. */
export type AskAnswerSubmit = (
  actionId: string,
  resolution: string | Record<string, string>,
  opts?: { onSuccess?: () => void },
) => void;

const AskAnswerHostContext = createContext(false);

/**
 * No live pause. A card outside the host stays visible rather than hiding itself. A list that
 * draws its messages itself provides the pauses found in them here, over the host's.
 */
export const LiveAskPausesContext: Context<LiveAskPauses | null> =
  createContext<LiveAskPauses | null>(null);

export function AskAnswerHostProvider({
  saveDrafts,
  liveAskPauses = null,
  children,
}: {
  saveDrafts: boolean;
  /**
   * Which ask calls already have an interactive pause. The host owns the subscription;
   * absent data leaves the in-progress card visible.
   */
  liveAskPauses?: LiveAskPauses | null;
  children?: ReactNode;
}): ReactNode {
  return (
    <AskAnswerHostContext.Provider value={saveDrafts}>
      <LiveAskPausesContext.Provider value={liveAskPauses}>
        {children}
      </LiveAskPausesContext.Provider>
    </AskAnswerHostContext.Provider>
  );
}

export function useAskAnswerHost(): boolean {
  return useContext(AskAnswerHostContext);
}

/** The host's live pauses, or none outside a provider. */
export function useLiveAskPauses(): LiveAskPauses | null {
  return useContext(LiveAskPausesContext);
}

const noPauses: LiveAskPauses = { ids: [], hasUnattributed: false };

/**
 * The live pauses in the messages a list draws, for the list to provide over the host's, which
 * may be told of a change a moment later, or read another conversation: the list would then draw
 * a question twice. A hook, as the list draws every frame of a reply: a component around it would
 * be drawn with each.
 */
export function useDrawnAskPauses(messages: TMessage[] | null): LiveAskPauses {
  /** Kept while its content is the same, so a frame of a reply redraws no progress card. */
  const previous = useRef(noPauses);
  return useMemo(() => {
    previous.current = replaceEqualDeep(previous.current, collectLiveAskToolCallIds(messages));
    return previous.current;
  }, [messages]);
}
