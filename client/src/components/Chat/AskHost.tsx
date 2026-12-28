import { useMemo, useRef } from 'react';
import { replaceEqualDeep } from '@tanstack/react-query';
import { collectLiveAskToolCallIds } from '@librechat/chat';
import { AskAnswerHostProvider } from '@librechat/chat/react';
import type { LiveAskPauses } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';

const noPauses: LiveAskPauses = { ids: [], hasUnattributed: false };

/**
 * The chat's ask host: whether drafts are saved, and which ask calls are already interactive.
 *
 * The pauses come from the messages the screen draws, not from a second reader of their cache. The
 * cache tells its readers of a change a moment later, and a reader that redraws in between already
 * has the new messages, so two readers can differ and the question is drawn twice.
 */
export default function AskHost({
  messages,
  saveDrafts,
  children,
}: {
  messages: TMessage[] | null;
  saveDrafts: boolean;
  children?: ReactNode;
}) {
  /** Kept while its content is the same, so a frame of a reply redraws no progress card. */
  const previous = useRef(noPauses);
  const pauses = useMemo(() => {
    previous.current = replaceEqualDeep(previous.current, collectLiveAskToolCallIds(messages));
    return previous.current;
  }, [messages]);
  return (
    <AskAnswerHostProvider saveDrafts={saveDrafts} liveAskPauses={pauses}>
      {children}
    </AskAnswerHostProvider>
  );
}
