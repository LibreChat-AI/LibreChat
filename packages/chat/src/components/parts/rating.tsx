import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { Button, useLocalize } from '@librechat/client';
import type { StoredContentPart, TAttachment, ToolRating } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { CallMark, MarkKind } from '../../core/parts/marks';
import { callKey, certainty, isSure, markKind, ratedKind, ratingOf } from '../../core/parts/marks';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import { getToolCallIntent } from '../../react/parts/intent';
import { useMessagesHost } from '../../react/messages/host';
import { useChatActions } from '../../react/chat/actions';
import { summarizeSpan } from '../../core/parts/outcome';
import { useMessageContext } from '../../react/message';
import { ChatContext } from '../../react/chat/context';

const REASONS: Record<Exclude<NonNullable<ToolRating['reason']>, 'other'>, TranslationKeys> = {
  cut_off: 'com_ui_rating_cut_off',
  nothing_relevant: 'com_ui_rating_nothing_relevant',
  only_part: 'com_ui_rating_only_part',
  wrong_target: 'com_ui_rating_wrong_target',
};

/** Without a reason of its own, most often an error, a doubt still says what is missing. */
function reasonKey(kind: 'partly' | 'no', reason: ToolRating['reason']): TranslationKeys {
  if (reason && reason !== 'other') {
    return REASONS[reason];
  }
  return kind === 'partly' ? 'com_ui_rating_other_partly' : 'com_ui_rating_other';
}

function verdictKey(kind: MarkKind, sure: boolean): TranslationKeys {
  switch (kind) {
    case 'yes':
      return sure ? 'com_ui_rating_yes' : 'com_ui_rating_yes_maybe';
    case 'no':
      return sure ? 'com_ui_rating_no' : 'com_ui_rating_no_maybe';
    case 'partly':
      return sure ? 'com_ui_rating_partly' : 'com_ui_rating_partly_maybe';
    case 'failed':
      return 'com_ui_tool_failed';
    default:
      return 'com_ui_rating_unrated';
  }
}

/** The words for a mark: what it means, how sure it is, and why. */
export function useMarkText(): (mark: Pick<CallMark, 'kind' | 'rating'>) => {
  verdict: string;
  /** "over 90% sure", or empty when the check is less sure or gave no chance. */
  chance: string;
  reason: string;
} {
  const localize = useLocalize();
  return useCallback(
    ({ kind, rating }) => {
      const sure = isSure(rating);
      const words = localize(verdictKey(kind, sure));
      const named = kind !== 'failed' && sure && certainty(rating) != null;
      const chance = named ? localize('com_ui_rating_sure') : '';
      return {
        verdict: chance ? `${words}, ${chance}` : words,
        chance,
        reason:
          (kind === 'no' || kind === 'partly') && rating
            ? localize(reasonKey(kind, rating.reason))
            : '',
      };
    },
    [localize],
  );
}

/** One mark for each call of a span. Empty until a call of it has a rating. */
export function useCallMarks(
  parts: ReadonlyArray<StoredContentPart | undefined> | undefined,
  attachments?: Record<string, TAttachment[] | undefined>,
): CallMark[] {
  const localize = useLocalize();
  return useMemo(() => {
    if (!parts?.some((part) => part != null && ratingOf(part) != null)) {
      return [];
    }
    const { metaOf } = summarizeSpan(parts, attachments);
    const marks: CallMark[] = [];
    for (const part of parts) {
      const meta = part == null ? null : metaOf(part);
      if (part?.type !== 'tool_call' || meta == null) {
        continue;
      }
      const call = part.tool_call;
      const rating = ratingOf(part);
      const intent = call != null && 'args' in call ? getToolCallIntent(call.args) : undefined;
      const kind = markKind(meta, rating);
      if (kind == null) {
        continue;
      }
      marks.push({
        key: callKey(call),
        rating,
        title: intent ?? meta.label ?? getToolDisplayLabel(meta.name, localize),
        kind,
      });
    }
    return marks;
  }, [parts, attachments, localize]);
}

interface Rated {
  key: string;
  id?: string;
  stepId?: string;
  title: string;
  rating?: ToolRating;
  /** Tells the wrapper that the card puts the note itself, right under its row. */
  place: () => () => void;
}
const RatedCallContext = createContext<Rated | null>(null);

/** The call a row stands for, and its rating. */
export function useRatedCall(): Rated | null {
  return useContext(RatedCallContext);
}

const noAccept = () => undefined;

interface NoteProps {
  call: Rated & { rating: ToolRating };
  open?: boolean;
}

/** What the reader can do about a call in doubt, where the chat is theirs to act in. */
function Actions({ call, reason }: { call: Rated; reason: string }): ReactElement {
  const localize = useLocalize();
  const { sendMessage, status } = useChatActions();
  const { messageId, conversationId } = useMessageContext();
  const { useAcceptRating = noAccept } = useMessagesHost();
  const accept = useAcceptRating(conversationId ?? '', messageId);
  const { id, stepId, title } = call;
  /** The answer that is being written is stored when it ends, so there is nothing to change yet. */
  const busy = status === 'streaming' || status === 'submitted';
  return (
    <span className="flex shrink-0 items-center gap-4">
      <Button
        variant="alert-action"
        size="bare"
        className="touch:min-h-11"
        disabled={busy}
        onClick={() => {
          void sendMessage({
            text: localize('com_ui_rating_look_again_text', { 0: title, 1: reason }),
          });
        }}
      >
        {localize('com_ui_rating_look_again')}
      </Button>
      {accept != null && id && conversationId && (
        <Button
          variant="alert-action"
          size="bare"
          className="touch:min-h-11"
          disabled={busy}
          onClick={({ currentTarget }) => {
            /** The note goes away, so focus moves to the row above it. */
            const row = currentTarget.closest('[role="note"]')?.previousElementSibling;
            row?.querySelector('button')?.focus({ preventScroll: true });
            accept({ toolCallId: id, stepId });
          }}
        >
          {localize('com_ui_rating_fine')}
        </Button>
      )}
    </span>
  );
}

function DoubtNote({ call, open = false }: NoteProps): ReactElement {
  const localize = useLocalize();
  const text = useMarkText();
  /** Absent in search results and the conversation of a subagent, which only show messages. */
  const chat = useContext(ChatContext);
  const { rating, title } = call;
  const { reason, chance } = text({ kind: ratedKind(rating), rating });
  return (
    <div
      role="note"
      aria-label={localize('com_ui_rating_note', { 0: title })}
      data-testid="doubt-note"
      className="border-status-warning bg-surface-secondary text-text-primary ms-8 mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-e-md border-s-2 px-3 py-1.5 text-sm"
    >
      <span className="min-w-0 flex-1 basis-48">
        {reason}
        {open && chance && <span className="text-text-secondary"> ({chance})</span>}
      </span>
      {chat != null && chat.readOnly !== true && <Actions call={call} reason={reason} />}
    </div>
  );
}

/** A doubtful call says why at once. A good one says how sure that is once it is open. */
function Note({ call, open = false }: { call: Rated; open?: boolean }): ReactElement | null {
  const text = useMarkText();
  const { rating } = call;
  if (rating == null) {
    return null;
  }
  if (ratedKind(rating) !== 'yes') {
    return <DoubtNote call={{ ...call, rating }} open={open} />;
  }
  return open ? (
    <p className="text-text-secondary ms-8 mb-2 text-xs">{text({ kind: 'yes', rating }).verdict}</p>
  ) : null;
}

/** The note of a doubtful call, for a card whose row has more under it. */
export function RowNote({ open }: { open: boolean }): ReactElement | null {
  const call = useRatedCall();
  const place = call?.place;
  useLayoutEffect(() => place?.(), [place]);
  return call && <Note call={call} open={open} />;
}

/** Tells the row its rating, and lets a doubtful call say why under it. */
export function RatedCall({
  call,
  rating,
  name = '',
  args,
  children,
}: {
  call: { id?: string; stepId?: string };
  rating?: ToolRating;
  name?: string;
  args?: string | Record<string, unknown>;
  children: ReactNode;
}): ReactElement {
  const localize = useLocalize();
  const key = callKey(call);
  const title =
    rating == null ? '' : (getToolCallIntent(args) ?? getToolDisplayLabel(name, localize));
  const [placed, setPlaced] = useState(false);
  const place = useCallback(() => {
    setPlaced(true);
    return () => setPlaced(false);
  }, []);
  const { id, stepId } = call;
  const value = useMemo(
    () => ({ key, id, stepId, title, rating, place }),
    [key, id, stepId, title, rating, place],
  );
  return (
    <RatedCallContext.Provider value={value}>
      {children}
      {!placed && <Note call={value} />}
    </RatedCallContext.Provider>
  );
}
