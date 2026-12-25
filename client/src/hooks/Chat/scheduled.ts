import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys } from 'librechat-data-provider';
import type { TScheduledChat } from 'librechat-data-provider';
import { invalidateConversationLists } from '~/utils';
import { useActiveJobs } from '~/data-provider';

/**
 * How long an open chat asks for a run that is due and does not start. A server that is busy
 * starts it later than that; returning to the tab finds its answer then.
 */
export const SCHEDULED_START_WAIT_MS = 10 * 60_000;

/** The longest delay a timer takes; a later time is reached in steps. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** The last known plan of one chat. */
type Plan = Pick<TScheduledChat, 'nextRunAt' | 'running'> & { id: string };

/** A run is over once it is gone from the list, or once its planned time moved on without it:
 *  the server records a run as started before it plans the next one. */
function hasEnded(before: Plan, next: Plan): boolean {
  if (next.running) {
    return false;
  }
  return (
    before.running === true || (before.nextRunAt != null && before.nextRunAt !== next.nextRunAt)
  );
}

/**
 * Shows the answer a schedule wrote into the open chat. Such a run has a private stream, so
 * there is nothing to attach to: the page learns when the next run is planned from the
 * active-jobs answer it already reads, stays quiet until then, asks while the run is due or
 * going on, and reads the messages again once it is over.
 */
export default function useScheduledAnswer(
  conversationId: string | null | undefined,
  isSubmitting: boolean,
): void {
  const queryClient = useQueryClient();
  const id = conversationId === Constants.NEW_CONVO ? null : conversationId;
  const [expected, setExpected] = useState(false);
  /** The chat whose messages are older than its last scheduled run. */
  const [stale, setStale] = useState<string | null>(null);
  const plan = useRef<Plan | null>(null);

  const { data } = useActiveJobs(id != null, expected);
  /** An answer without the plans means the server could not read them: the last ones stand. */
  const [plans, setPlans] = useState(data?.scheduled);
  if (data?.scheduled != null && data.scheduled !== plans) {
    setPlans(data.scheduled);
  }
  const chat = plans?.find((entry) => entry.conversationId === id);
  const nextRunAt = chat?.nextRunAt;
  const running = chat?.running;

  useEffect(() => {
    if (id == null) {
      plan.current = null;
      return;
    }
    const before = plan.current;
    const next = { id, nextRunAt, running };
    plan.current = next;
    if (before?.id === id && hasEnded(before, next)) {
      setStale(id);
    }
  }, [id, nextRunAt, running]);

  useEffect(() => {
    if (running) {
      setExpected(true);
      return;
    }
    setExpected(false);
    if (id == null || nextRunAt == null) {
      return;
    }
    const due = new Date(nextRunAt).getTime();
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      const left = due - Date.now();
      if (left > 0) {
        timer = setTimeout(wait, Math.min(left, MAX_DELAY_MS));
        return;
      }
      setExpected(true);
      timer = setTimeout(() => setExpected(false), SCHEDULED_START_WAIT_MS);
    };
    wait();
    return () => clearTimeout(timer);
  }, [id, nextRunAt, running]);

  /** An answer this page is receiving writes the end of the history itself, so the read waits
   *  for it. The mark is cleared only by a read nothing else wrote over in the meantime. */
  useEffect(() => {
    if (stale == null || stale !== id || isSubmitting) {
      return;
    }
    let current = true;
    const messages = [QueryKeys.messages, id];
    const writes = () => queryClient.getQueryState(messages)?.dataUpdateCount ?? 0;
    const reload = async () => {
      let extra = 1;
      while (current && extra > 0) {
        const start = writes();
        await queryClient.invalidateQueries(messages);
        extra = writes() - start - 1;
      }
      if (!current) {
        return;
      }
      if (extra === 0) {
        setStale(null);
      }
      /** After the messages, so that a list which names the new answer finds it on screen. */
      await invalidateConversationLists(queryClient);
    };
    reload().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [id, stale, isSubmitting, queryClient]);
}
