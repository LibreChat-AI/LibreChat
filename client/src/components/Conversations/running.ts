import { UNSEEN_REPLY_WATERMARK } from 'librechat-data-provider';
import type { TConversation, GroupedConversations } from 'librechat-data-provider';
import type { ConversationGroupOptions } from '~/utils/convos';
import type { ActiveJobsResponse } from '~/data-provider';
import { isTemporaryConversation } from '~/utils/conversation';
import { isConversationUnseen } from '~/utils/convos';

export const WAITING_CHATS_GROUP = 'com_ui_work_needs_you';
export const RUNNING_CHATS_GROUP = 'com_ui_running_chats';
export const FINISHED_CHATS_GROUP = 'com_ui_finished_chats';

/** Groups that hold chats by what they are doing rather than by date; their headings
 *  carry a count. */
export const isStatusGroup = (groupName: string): boolean =>
  groupName === WAITING_CHATS_GROUP ||
  groupName === RUNNING_CHATS_GROUP ||
  groupName === FINISHED_CHATS_GROUP;

const noUnlistedIds: string[] = [];
const noWaitingIds: ReadonlySet<string> = new Set();

/** Status groups only make sense over the newest-first list: under any other order a
 *  chat lifted to the top would read as the first by title or by creation. */
function showsStatusGroups(options: ConversationGroupOptions): boolean {
  return !options.includePinned && options.field === 'updatedAt' && options.direction === 'desc';
}

/** Missing intent is legacy/unknown, not evidence of a newly finished reply. */
function isFinishedUnseen(conversation: TConversation): boolean {
  return (
    conversation.isMarkedUnread === false &&
    conversation.lastSeenAt === UNSEEN_REPLY_WATERMARK &&
    conversation.lastResponseIsManual !== true &&
    isConversationUnseen(conversation)
  );
}

function newestFirst(a: TConversation, b: TConversation): number {
  return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
}

/** The chats that an answer is being written into, whether or not the page can follow its stream. */
export function runningChats(jobs?: ActiveJobsResponse): Set<string> {
  return new Set([
    ...(jobs?.activeJobIds ?? []),
    ...(jobs?.waitingJobIds ?? []),
    ...Object.keys(jobs?.answering ?? {}),
  ]);
}

/** Background work affects the list only. It must not delay the reply watcher,
 * suppress an unread mark, or turn the parent into a stream to resume. */
export function besideChats(jobs?: ActiveJobsResponse): ReadonlySet<string> {
  const ids = jobs?.besideJobIds;
  return ids?.length ? new Set(ids) : noWaitingIds;
}

/** The chats paused waiting for this person to answer a request or question. */
export function waitingChats(jobs?: ActiveJobsResponse): ReadonlySet<string> {
  const ids = jobs?.waitingJobIds;
  return ids != null && ids.length > 0 ? new Set(ids) : noWaitingIds;
}

/** Running chats the grouped rows do not hold: chats filed in a project, pinned chats,
 *  which the date groups leave to their own section, and chats past the loaded pages. */
export function unlistedRunningIds(
  groups: GroupedConversations,
  activeJobIds: ReadonlySet<string>,
): string[] {
  if (activeJobIds.size === 0) {
    return noUnlistedIds;
  }
  const unlisted = new Set(activeJobIds);
  for (const [, conversations] of groups) {
    for (const conversation of conversations) {
      if (conversation.conversationId) {
        unlisted.delete(conversation.conversationId);
      }
    }
  }
  return unlisted.size === 0 ? noUnlistedIds : [...unlisted];
}

/** Tells the chats whose record is worth a request from those with only API runs, which can be many
 *  at once. Background work counts: after a reload no list may hold its chat. */
export function splitRunningIds(
  ids: readonly string[],
  jobs?: ActiveJobsResponse,
): [toFetch: string[], answering: string[]] {
  const toFetch = new Set([
    ...(jobs?.activeJobIds ?? []),
    ...(jobs?.waitingJobIds ?? []),
    ...(jobs?.besideJobIds ?? []),
  ]);
  return [ids.filter((id) => toFetch.has(id)), ids.filter((id) => !toFetch.has(id))];
}

/**
 * Partition the existing server-ordered groups without re-sorting them on every job update.
 * Waiting chats ("Needs you") lead, followed by Running chats and then chats whose reply
 * arrived unseen (Finished), so a run that needs attention or just ended stays near the top.
 * `unlisted` adds active chats those groups never held, so every waiting or running chat is
 * listed; the date groups are still built only from the rows they were given.
 */
export function groupConversationsByStatus(
  groups: GroupedConversations,
  activeJobIds: ReadonlySet<string>,
  options: ConversationGroupOptions,
  unlisted: readonly TConversation[] = [],
  waitingIds: ReadonlySet<string> = noWaitingIds,
): GroupedConversations {
  if (!showsStatusGroups(options)) {
    return groups;
  }

  const running: TConversation[] = [];
  const finished: TConversation[] = [];
  const runningIds = new Set<string>();
  const remaining: GroupedConversations = [];
  for (const [groupName, conversations] of groups) {
    const idle: TConversation[] = [];
    for (const conversation of conversations) {
      const id = conversation.conversationId;
      if (id && activeJobIds.has(id)) {
        running.push(conversation);
        runningIds.add(id);
      } else if (isFinishedUnseen(conversation)) {
        finished.push(conversation);
      } else {
        idle.push(conversation);
      }
    }
    if (idle.length > 0) {
      remaining.push([groupName, idle]);
    }
  }

  const added =
    activeJobIds.size === 0
      ? []
      : unlisted.filter((conversation) => {
          const id = conversation.conversationId;
          if (
            !id ||
            conversation.isArchived === true ||
            isTemporaryConversation(conversation) ||
            !activeJobIds.has(id) ||
            runningIds.has(id)
          ) {
            return false;
          }
          runningIds.add(id);
          return true;
        });

  if (running.length === 0 && finished.length === 0 && added.length === 0) {
    return groups;
  }
  const statusGroups: GroupedConversations = [];
  if (running.length > 0 || added.length > 0) {
    const runningGroup = added.length === 0 ? running : [...running, ...added].sort(newestFirst);
    const waits = ({ conversationId }: TConversation) =>
      conversationId != null && waitingIds.has(conversationId);
    /** Whoever comes back answers first, so the chats that wait lead the ones that run. */
    const waiting = runningGroup.filter(waits);
    if (waiting.length > 0) {
      statusGroups.push([WAITING_CHATS_GROUP, waiting]);
    }
    if (waiting.length < runningGroup.length) {
      statusGroups.push([RUNNING_CHATS_GROUP, runningGroup.filter((chat) => !waits(chat))]);
    }
  }
  if (finished.length > 0) {
    statusGroups.push([FINISHED_CHATS_GROUP, finished]);
  }
  const pulled = running.length > 0 || finished.length > 0;
  return [...statusGroups, ...(pulled ? remaining : groups)];
}
