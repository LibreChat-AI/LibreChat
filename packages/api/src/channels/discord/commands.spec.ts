import { discordAccountLabel, discordConsentLabel } from './commands';

describe('private account confirmation labels', () => {
  const ticket = 'abcdef0187654321';
  it('escapes Markdown and neutralizes user and role mentions', () => {
    const name = '**Sam** @everyone <@&123>';
    expect(discordAccountLabel(name, ticket)).toBe(name);
    expect(discordConsentLabel(name)).toBe('\\*\\*Sam\\*\\* @\u200beveryone \\<@\u200b&123\\>');
  });

  it.each([
    undefined,
    ' ',
    'sam@example.org',
    'https://example.test',
    '123456789012345678',
    'Sam\u202e',
  ])('uses the same verification code when the account name is unsafe', (name) => {
    const label = discordAccountLabel(name, ticket);
    expect(label).toBe('Verification code ABCDEF01');
    expect(discordConsentLabel(label)).toBe(label);
  });

  it('truncates the name on a Unicode code point boundary', () => {
    expect(discordAccountLabel('😺'.repeat(65), ticket)).toBe('😺'.repeat(60));
  });
});
