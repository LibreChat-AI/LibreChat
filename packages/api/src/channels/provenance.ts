import { isSlackPermalink } from 'librechat-data-provider';
import type { TConversationChannel } from 'librechat-data-provider';
import type { ChannelRunRecord } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

/** The parent of a lane's first turn; a later turn continues a conversation stamped already. */
const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const THREAD_KEY = /^([^:\s/\\]+):(\d{1,10}\.\d{1,6})$/;

export interface ChannelProvenanceDependencies {
  stamp: (user: string, conversationId: string, channel: TConversationChannel) => Promise<boolean>;
  /** The channel's name for the mark; none for a DM or when Slack refuses. */
  channelName?: (workspaceId: string, channelId: string) => Promise<string | undefined>;
  /** The thread's Slack permalink, so Open in Slack lands on the thread; none when Slack refuses. */
  permalink?: (workspaceId: string, channelId: string, ts: string) => Promise<string | undefined>;
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
}

/**
 * Marks the conversation a Slack thread started, once its first answer is stored. The mark is
 * display metadata only: a failure is logged and never withholds the answer.
 */
export function createChannelProvenance(
  deps: ChannelProvenanceDependencies,
): (run: ChannelRunRecord) => Promise<void> {
  return async (run) => {
    const execution = run.execution;
    if (!execution?.conversationId || execution.parentMessageId !== ROOT_PARENT) return;
    const { externalChannelId: channelId, externalThreadKey, actor } = run.admission;
    const thread = THREAD_KEY.exec(externalThreadKey);
    const threadTs = thread?.[1] === channelId ? thread[2] : undefined;
    const { workspaceId } = run;
    try {
      const [name, url] = await Promise.all([
        workspaceId && deps.channelName
          ? deps.channelName(workspaceId, channelId).catch(() => undefined)
          : undefined,
        workspaceId && threadTs && deps.permalink
          ? deps.permalink(workspaceId, channelId, threadTs).catch(() => undefined)
          : undefined,
      ]);
      await deps.stamp(run.principal.userId, execution.conversationId, {
        provider: 'slack',
        teamId: actor.teamId,
        channelId,
        ...(threadTs && { threadTs }),
        ...(name && { name }),
        ...(isSlackPermalink(url) && { url }),
      });
    } catch (error) {
      deps.logError(getSafeErrorMetadata(error));
    }
  };
}
