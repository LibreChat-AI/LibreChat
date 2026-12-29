import { useCallback, useEffect, useRef, useState } from 'react';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TMessage, TScheduledChat } from 'librechat-data-provider';
import {
  useActiveJobs,
  useScheduledChat,
  askScheduledChat,
  useGetStartupConfig,
  expireScheduledChats,
  ACTIVE_JOBS_POLL_MS,
} from '~/data-provider';
import { fixedSchedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { watchScheduleChanges } from '~/data-provider/Schedules/tabs';
import { invalidateConversationLists } from '~/utils';

/** The longest delay a timer takes; a later time is reached in steps. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** How often, and how many times in a row, a failed read of the messages is tried again without
 *  anything else happening. An active-jobs answer, as on return to the tab, always tries. */
export const READ_RETRY_MS = 15_000;
export const READ_RETRY_LIMIT = 4;

/** A run is over once it is gone, or once its planned time moved on without it: the server
 *  records a run as started before it plans the next one. */
function hasEnded(before: TScheduledChat, next: TScheduledChat): boolean {
  if (next.running) {
    return false;
  }
  return (
    before.running === true || (before.nextRunAt != null && before.nextRunAt !== next.nextRunAt)
  );
}

/** Whether the last message of the chat still waits for an answer. Undefined until it is loaded. */
function useEndsInQuestion(conversationId: string | null): boolean | undefined {
  const { data } = useQuery<TMessage[], unknown, boolean>({
    queryKey: [QueryKeys.messages, conversationId],
    enabled: false,
    select: (messages) => messages[messages.length - 1]?.isCreatedByUser === true,
  });
  return data;
}

/**
 * Shows the answer that a schedule, or a run started through the API, wrote into the open chat.
 * Such a run has a private stream, so there is nothing to attach to. The active-jobs answer names
 * the chats that API runs write into. What schedules plan for the chat comes with it too: the page
 * stays quiet until then, asks while the run is due or going on, and reads the messages again once
 * it is over.
 */
export default function useScheduledAnswer(
  conversationId: string | null | undefined,
  isSubmitting: boolean,
): void {
  const queryClient = useQueryClient();
  const { data: config } = useGetStartupConfig();
  const chat =
    conversationId != null && conversationId !== Constants.NEW_CONVO ? conversationId : null;
  const id = fixedSchedulesEnabled(config?.interface?.schedules) ? chat : null;
  const { data: jobs, dataUpdatedAt } = useActiveJobs(chat != null);
  const plan = useScheduledChat(id);
  const nextRunAt = plan?.nextRunAt;
  /** The chat whose messages may be older than its last scheduled run. Every mark is a new
   *  value, so that one which arrives while the mark before it is read is not lost. */
  const [stale, setStale] = useState<{ id: string } | null>(null);
  /** Counts the times the read is tried again. */
  const [attempt, setAttempt] = useState(0);
  const failures = useRef({ inARow: 0, waiting: false });
  const seen = useRef<{ id: string; plan: TScheduledChat } | null>(null);

  const mark = useCallback((chat: string) => {
    failures.current.inARow = 0;
    setStale({ id: chat });
  }, []);

  const endsInQuestion = useEndsInQuestion(chat);

  /** A run with a stream of its own, such as one started through the API, is listed once its
   *  question is stored and until its answer is. So the messages have moved whenever the runs of
   *  the chat are others, also when one follows another between two answers. */
  // Redis can list the same runs in a different order. Sort a copy to leave the cache intact.
  const runs =
    jobs == null || chat == null
      ? undefined
      : (jobs.answering?.[chat]?.slice().sort().join() ?? '');
  const written = useRef<{ chat: string; runs: string; checked: boolean } | null>(null);
  useEffect(() => {
    if (chat == null || runs == null) {
      return;
    }
    const last = written.current?.chat === chat ? written.current : null;
    const moved = last != null && last.runs !== runs;
    /** The first messages may have been read just before the question of a listed run was stored.
     *  That shows once they are here, which can be after the run is known. */
    const checked = last?.checked === true || moved || endsInQuestion != null;
    const missed = last?.checked !== true && runs !== '' && endsInQuestion === false;
    written.current = { chat, runs, checked };
    if (moved || missed) {
      mark(chat);
    }
  }, [chat, endsInQuestion, runs, mark]);

  /** Nothing polls while no run is known, so a chat that ends in a question asks for one. */
  const unanswered = endsInQuestion === true && !isSubmitting;
  useEffect(() => {
    if (!unanswered) {
      return;
    }
    const ask = () =>
      void queryClient.refetchQueries(
        { queryKey: [QueryKeys.activeJobs] },
        { cancelRefetch: false },
      );
    /** A recent answer may be from just before the run was listed, so it is asked again after it. */
    const asked = queryClient.getQueryState([QueryKeys.activeJobs])?.dataUpdatedAt ?? 0;
    const wait = asked + ACTIVE_JOBS_POLL_MS - Date.now();
    if (wait <= 0) {
      ask();
      return;
    }
    const timer = setTimeout(ask, wait);
    return () => clearTimeout(timer);
  }, [chat, unanswered, queryClient]);

  /** The page's first request has asked already; a chat opened later asks for itself. */
  useEffect(() => {
    if (id == null) {
      return;
    }
    void askScheduledChat(queryClient, id);
    return () => expireScheduledChats(queryClient);
  }, [id, queryClient]);

  /** Another tab changed or started a schedule of this chat: the plan is asked anew, and the
   *  messages are read once in case the run it started is over already. */
  useEffect(() => {
    if (id == null) {
      return;
    }
    return watchScheduleChanges(queryClient, id, () => mark(id));
  }, [id, mark, queryClient]);

  /** The agent may have planned something in the answer that just ended. The next poll asks:
   *  polling goes on for a while after the last job. */
  const answering = id != null && jobs?.activeJobIds.includes(id) === true;
  useEffect(() => {
    if (answering) {
      return () => expireScheduledChats(queryClient);
    }
  }, [answering, queryClient]);

  useEffect(() => {
    if (id == null || plan == null) {
      return;
    }
    const last = seen.current;
    seen.current = { id, plan };
    if (last?.id === id && hasEnded(last.plan, plan)) {
      mark(id);
    }
  }, [id, mark, plan]);

  useEffect(() => {
    if (id == null || nextRunAt == null) {
      return;
    }
    const left = () => new Date(nextRunAt).getTime() - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      timer = setTimeout(
        () => {
          if (left() > 0) {
            wait();
            return;
          }
          expireScheduledChats(queryClient);
          void askScheduledChat(queryClient, id);
        },
        Math.min(left(), MAX_DELAY_MS),
      );
    };
    if (left() > 0) {
      wait();
    }
    return () => clearTimeout(timer);
  }, [id, nextRunAt, queryClient]);

  useEffect(() => {
    if (failures.current.waiting) {
      setAttempt((count) => count + 1);
    }
  }, [dataUpdatedAt]);

  /** An answer this page is receiving writes the end of the history itself, so the read waits
   *  for it. A read clears only the mark it was started for, and only when nothing else wrote
   *  over it in the meantime. */
  useEffect(() => {
    if (stale == null || stale.id !== chat || isSubmitting) {
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failed = failures.current;
    const messages = [QueryKeys.messages, chat];
    const writes = () => queryClient.getQueryState(messages)?.dataUpdateCount ?? 0;
    const reload = async () => {
      let extra = 1;
      while (current && extra > 0) {
        const start = writes();
        /** A first load still on its way is joined, not replaced, and may predate the mark. */
        const joined = start === 0 && queryClient.isFetching(messages) > 0;
        await queryClient.invalidateQueries(messages);
        extra = writes() - start - 1;
        if (joined && extra === 0) {
          extra = 1;
        }
      }
      if (!current) {
        return;
      }
      if (extra < 0) {
        failed.waiting = true;
        failed.inARow += 1;
        if (failed.inARow <= READ_RETRY_LIMIT) {
          timer = setTimeout(() => setAttempt((count) => count + 1), READ_RETRY_MS);
        }
        return;
      }
      failed.inARow = 0;
      /** A newer mark may be waiting for the page to draw it: it stays. */
      setStale((latest) => (latest === stale ? null : latest));
      /** After the messages, so that a list which names the new answer finds it on screen. */
      await invalidateConversationLists(queryClient);
    };
    reload().catch(() => undefined);
    return () => {
      current = false;
      failed.waiting = false;
      clearTimeout(timer);
    };
  }, [chat, stale, attempt, isSubmitting, queryClient]);
}
