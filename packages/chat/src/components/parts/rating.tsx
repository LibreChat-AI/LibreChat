import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { Button, useLocalize } from '@librechat/client';
import type { ToolRating } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import { certainty, isDoubtful } from '../../core/parts/rating';
import { getToolCallIntent } from '../../react/parts/intent';
import { useMessagesHost } from '../../react/messages/host';
import { useChatActions } from '../../react/chat/actions';
import { useMessageContext } from '../../react/message';
import { ChatContext } from '../../react/chat/context';

const REASONS: Record<Exclude<NonNullable<ToolRating['reason']>, 'other'>, TranslationKeys> = {
  cut_off: 'com_ui_rating_cut_off',
  nothing_relevant: 'com_ui_rating_nothing_relevant',
  only_part: 'com_ui_rating_only_part',
  wrong_target: 'com_ui_rating_wrong_target',
};

/** Without a reason of its own, most often an error, a doubt still says what is missing. */
function reasonKey({ verdict, reason }: ToolRating): TranslationKeys {
  if (reason && reason !== 'other') {
    return REASONS[reason];
  }
  return verdict === 'partly' ? 'com_ui_rating_unshown_partly' : 'com_ui_rating_unshown';
}

/** How many results under a header need a look. A screen reader hears what the number counts. */
export function DoubtCount({ count, id }: { count: number; id?: string }): ReactElement {
  const localize = useLocalize();
  return (
    <span id={id} className="shrink-0 font-normal" data-testid="doubt-count">
      <span aria-hidden="true">
        <span className="text-text-secondary">· </span>
        <span className="text-status-warning">
          {localize('com_ui_rating_n_to_look_at', { 0: String(count) })}
        </span>
      </span>
      <span className="sr-only">{localize('com_ui_rating_look_label', { 0: String(count) })}</span>
    </span>
  );
}

interface Rated {
  id?: string;
  stepId?: string;
  title: string;
  rating?: ToolRating;
  /** Tells the wrapper that the card puts the note itself, right under its row. */
  place: () => () => void;
}
const RatedCallContext = createContext<Rated | null>(null);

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
  /** Absent in search results and the conversation of a subagent, which only show messages. */
  const chat = useContext(ChatContext);
  const { rating, title } = call;
  const reason = localize(reasonKey(rating));
  return (
    <div
      role="note"
      aria-label={localize('com_ui_rating_note', { 0: title })}
      data-testid="doubt-note"
      className="border-status-warning bg-surface-secondary text-text-primary ms-8 mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-e-md border-s-2 px-3 py-1.5 text-sm"
    >
      <span className="min-w-0 flex-1 basis-48">
        <span className="text-text-secondary">{localize('com_ui_rating_automatic')}</span> {reason}
        {open && certainty(rating) === 'sure' && (
          <span className="text-text-secondary"> ({localize('com_ui_rating_sure')})</span>
        )}
      </span>
      {chat != null && chat.readOnly !== true && <Actions call={call} reason={reason} />}
    </div>
  );
}

/** A doubtful call says why at once. A good one says how sure that is once it is open. */
function Note({ call, open = false }: { call: Rated; open?: boolean }): ReactElement | null {
  const localize = useLocalize();
  const { rating } = call;
  if (rating == null) {
    return null;
  }
  if (isDoubtful(rating)) {
    return <DoubtNote call={{ ...call, rating }} open={open} />;
  }
  if (!open) {
    return null;
  }
  const sure = certainty(rating);
  const words = localize(sure === 'probable' ? 'com_ui_rating_yes_maybe' : 'com_ui_rating_yes');
  return (
    <p className="text-text-secondary ms-8 mb-2 text-xs">
      {sure === 'sure' ? `${words}, ${localize('com_ui_rating_sure')}` : words}
    </p>
  );
}

/** The note of a doubtful call, for a card whose row has more under it. */
export function RowNote({ open }: { open: boolean }): ReactElement | null {
  const call = useContext(RatedCallContext);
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
  const title =
    rating == null ? '' : (getToolCallIntent(args) ?? getToolDisplayLabel(name, localize));
  const [placed, setPlaced] = useState(false);
  const place = useCallback(() => {
    setPlaced(true);
    return () => setPlaced(false);
  }, []);
  const { id, stepId } = call;
  const value = useMemo(
    () => ({ id, stepId, title, rating, place }),
    [id, stepId, title, rating, place],
  );
  return (
    <RatedCallContext.Provider value={value}>
      {children}
      {!placed && <Note call={value} />}
    </RatedCallContext.Provider>
  );
}
