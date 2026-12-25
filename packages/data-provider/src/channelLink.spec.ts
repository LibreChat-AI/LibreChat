import {
  isSlackConversationId,
  isWorkspaceIdentityChannelId,
  sanitizeSlackActorHandle,
  workspaceIdentityChannelId,
} from './channelLink';

describe('channelLink workspace identity helpers', () => {
  it('formats and detects workspace identity channel anchors', () => {
    expect(workspaceIdentityChannelId('T04ABC', 'A01APP')).toBe('workspace:A01APP:T04ABC');
    expect(isWorkspaceIdentityChannelId('workspace:A01APP:T04ABC')).toBe(true);
    expect(isWorkspaceIdentityChannelId('chan-123')).toBe(false);
  });

  it('sanitizes human Slack handles and rejects control, bidi, or mention syntax', () => {
    expect(sanitizeSlackActorHandle('  @alice.smith  ')).toBe('alice.smith');
    expect(sanitizeSlackActorHandle('Alice   Smith')).toBe('Alice Smith');
    expect(sanitizeSlackActorHandle('<!channel>')).toBeUndefined();
    expect(sanitizeSlackActorHandle('alice\u202ebob')).toBeUndefined();
    expect(sanitizeSlackActorHandle('alice@example.com')).toBeUndefined();
    expect(sanitizeSlackActorHandle('a'.repeat(100))).toHaveLength(80);
  });

  it('validates Slack conversation IDs for deep links', () => {
    expect(isSlackConversationId('C01234567')).toBe(true);
    expect(isSlackConversationId('D09876543')).toBe(true);
    expect(isSlackConversationId('G01234567')).toBe(true);
    expect(isSlackConversationId('U01234567')).toBe(false);
    expect(isSlackConversationId('C123&team=evil')).toBe(false);
  });
});
