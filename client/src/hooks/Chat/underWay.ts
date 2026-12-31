import { useMemo } from 'react';
import type { TMessage } from 'librechat-data-provider';
import { useAnsweringRun } from '~/data-provider';

/**
 * The messages of a chat without what a run that waits for its owner stored of its answer. Such a
 * run is not over, so the live row shows that answer, under the same id, and not as one that broke
 * off.
 */
export default function useWithoutUnderWay<T extends TMessage[] | null | undefined>(
  messages: T,
  conversationId?: string | null,
): T | TMessage[] {
  const run = useAnsweringRun(conversationId);
  return useMemo(() => {
    const isUnderWay = ({ messageId, unfinished }: TMessage) =>
      unfinished === true && messageId === run;
    return run != null && messages?.some(isUnderWay)
      ? messages.filter((message) => !isUnderWay(message))
      : messages;
  }, [messages, run]);
}
