import { discordChannelId } from './destination';

describe('Discord binding destination', () => {
  it.each(['456', ' https://discord.com/channels/123/456/ '])(
    'reads %s in the selected server',
    (value) => {
      expect(discordChannelId(value, '123')).toBe('456');
    },
  );
  it.each([
    'https://discord.com/channels/999/456',
    'https://discord.com.example/channels/123/456',
    'https://discord.com/channels/@me/456',
    'https://discord.com/channels/123/456/789',
    '',
  ])('rejects %s', (value) => {
    expect(discordChannelId(value, '123')).toBeUndefined();
  });
});
