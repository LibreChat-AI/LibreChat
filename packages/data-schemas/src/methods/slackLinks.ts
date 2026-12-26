import { nanoid } from 'nanoid';
import type { QueryFilter } from 'mongoose';
import type { ChannelIdentityRecord } from '~/models/channelIdentity';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createAgentChannelModel } from '~/models/channel';
import { slackIdentityFilter } from './channelProvider';

/** A shared workspace connection, named the way it was before it ended. */
export interface SlackConnection {
  tenantId: string | undefined;
  appId: string;
  teamId: string;
  workspaceId: string;
  /** Taken before the change that ended it was read: a link written later belongs to a new one. */
  endedAt: Date;
}

/**
 * Ends the account links made in a workspace connection, the way a personal disconnect ends one:
 * the workspace-wide links of its app and Slack team, and older ones made through an agent
 * connection of the workspace. Repeating it is safe.
 */
export async function endSlackLinks(
  mongoose: typeof import('mongoose'),
  { tenantId, appId, teamId, workspaceId, endedAt }: SlackConnection,
): Promise<void> {
  const connections = await createAgentChannelModel(mongoose)
    .find({
      tenantId: tenantId ?? { $in: [null, ''] },
      /* The type condition is what lets the partial workspace index serve this. */
      workspaceId: { $eq: workspaceId, $type: 'string' },
    })
    .select('channelId')
    .read('primary')
    .lean();
  const identities = createChannelIdentityModel(mongoose);
  const revision = nanoid();
  const end = (links: QueryFilter<ChannelIdentityRecord>) =>
    identities.updateMany(
      {
        ...slackIdentityFilter,
        tenantId: tenantId || '_',
        state: { $ne: 'revoked' },
        /* Also matches a link from before links carried this time. */
        updatedAt: { $not: { $gt: endedAt } },
        ...links,
      },
      {
        $set: { state: 'revoked', revision },
        $unset: { slackReply: '', pendingPrompt: '', pendingPromptMeta: '', replayOutcome: '' },
      },
      { runValidators: true },
    );
  const channelIds = connections.map((item) => item.channelId);
  /* A write for each kind of link: each then uses its own index, which one `$or` does not. */
  await Promise.all([
    end({ scope: 'workspace', 'identity.appId': appId, 'identity.teamId': teamId }),
    channelIds.length
      ? end({ scope: { $ne: 'workspace' }, 'identity.channelId': { $in: channelIds } })
      : null,
  ]);
}
