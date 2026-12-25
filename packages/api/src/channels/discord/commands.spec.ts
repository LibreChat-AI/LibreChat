import { discordAccountLabel } from './commands';

describe('private account confirmation labels', () => {
  const ticket = 'abcdef0187654321';
  it('keeps a safe account name as entered', () => {
    const name = '**Sam** @everyone <@&123>';
    expect(discordAccountLabel(name, ticket)).toBe(name);
  });

  it.each([
    undefined,
    ' ',
    'sam@example.org',
    'https://example.test',
    '123456789012345678',
    'Sam\u202e',
  ])('uses the same verification code when the account name is unsafe', (name) => {
    expect(discordAccountLabel(name, ticket)).toBe('Verification code ABCDEF01');
  });

  it('truncates the name on a Unicode code point boundary', () => {
    expect(discordAccountLabel('😺'.repeat(65), ticket)).toBe('😺'.repeat(60));
  });
});
