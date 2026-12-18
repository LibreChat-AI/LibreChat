import type { TConversationChannel } from 'librechat-data-provider';
import type { ChannelRunRecord } from '@librechat/data-schemas';
import { createChannelProvenance } from './provenance';

const ROOT = '00000000-0000-0000-0000-000000000000';

function run(parentMessageId: string): ChannelRunRecord {
  return {
    workspaceId: 'W1',
    principal: { userId: 'U-lc', channelRevision: '1' },
    admission: {
      externalChannelId: 'C123',
      externalThreadKey: 'C123:1700000000.000100',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
    },
    execution: { requestId: 'r1', conversationId: 'convo-1', parentMessageId },
  } as ChannelRunRecord;
}

describe('createChannelProvenance', () => {
  it('marks a thread conversation once, and keeps the mark when the name lookup fails', async () => {
    const stamped: TConversationChannel[] = [];
    const stamp = async (_user: string, _id: string, channel: TConversationChannel) => {
      stamped.push(channel);
      return true;
    };
    const named = createChannelProvenance({
      stamp,
      channelName: async () => 'general',
      logError: () => undefined,
    });
    await named(run(ROOT));
    await named(run('reply-1'));
    await createChannelProvenance({
      stamp,
      channelName: async () => {
        throw new Error('missing_scope');
      },
      logError: () => undefined,
    })(run(ROOT));

    expect(stamped).toEqual([
      {
        provider: 'slack',
        teamId: 'T1',
        channelId: 'C123',
        threadTs: '1700000000.000100',
        name: 'general',
      },
      { provider: 'slack', teamId: 'T1', channelId: 'C123', threadTs: '1700000000.000100' },
    ]);
  });
});
