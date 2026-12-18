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
    try {
      let name: string | undefined;
      if (run.workspaceId && deps.channelName) {
        name = await deps.channelName(run.workspaceId, channelId).catch(() => undefined);
      }
      await deps.stamp(run.principal.userId, execution.conversationId, {
        provider: 'slack',
        teamId: actor.teamId,
        channelId,
        ...(thread?.[1] === channelId && { threadTs: thread[2] }),
        ...(name && { name }),
      });
    } catch (error) {
      deps.logError(getSafeErrorMetadata(error));
    }
  };
}
