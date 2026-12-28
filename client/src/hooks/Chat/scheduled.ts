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

/** The last message of the chat, as far as it is loaded, if it still waits for an answer. */
function useOpenQuestion(conversationId: string | null): string | null {
  const { data } = useQuery<TMessage[], unknown, string | null>({
    queryKey: [QueryKeys.messages, conversationId],
    enabled: false,
    select: (messages) => {
      const last = messages[messages.length - 1];
      return last?.isCreatedByUser === true ? last.messageId : null;
    },
  });
  return data ?? null;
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

  /** A run with a stream of its own, such as one started through the API, stores its question as
   *  it begins and its answer before it ends. */
  const listed = jobs == null || chat == null ? undefined : jobs.answering?.includes(chat) === true;
  const question = useOpenQuestion(chat);
  const latestQuestion = useRef(question);
  latestQuestion.current = question;
  const written = useRef<{
    chat: string;
    listed: boolean;
    /** The question the chat ended in before the run, which is not the one of the run. */
    before: string | null;
    /** The active-jobs answers since then. */
    polls: number;
  } | null>(null);
  useEffect(() => {
    if (chat == null || listed == null) {
      return;
    }
    const last = written.current;
    if (last?.chat !== chat || last.listed !== listed) {
      const began = last?.chat === chat;
      const before = began ? latestQuestion.current : null;
      written.current = { chat, listed, before, polls: 0 };
      if (began) {
        mark(chat);
      }
      return;
    }
    if (!listed || (latestQuestion.current ?? last.before) !== last.before) {
      return;
    }
    /** The run is listed before it has stored its question. It is looked for ever more rarely,
     *  since Chat Completions stores one only with the answer. */
    last.polls += 1;
    if (Number.isInteger(Math.log2(last.polls))) {
      mark(chat);
    }
  }, [chat, listed, mark, dataUpdatedAt]);

  /** Nothing polls while no run is known, so a chat that ends in a question asks for one. */
  const unanswered = question != null && !isSubmitting;
  useEffect(() => {
    if (unanswered) {
      void queryClient.refetchQueries(
        { queryKey: [QueryKeys.activeJobs], stale: true },
        { cancelRefetch: false },
      );
    }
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
