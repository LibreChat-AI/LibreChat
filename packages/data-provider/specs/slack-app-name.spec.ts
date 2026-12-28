import {
  slackAppName,
  slackBotHandle,
  nameSlackManifest,
  configureSlackAppSchema,
} from '../src/types/channels';
import type { SlackWorkspaceManifest } from '../src/types/channels';

it.each([
  ['Acme (prod)', 'Acme prod'],
  ['  Nova\t\nHelper  ', 'Nova Helper'],
  ['Bot 🤖 ❤️', 'Bot'],
  ['a\u202Eb\u200Bc\u0007', 'abc'],
  ['Jürgen’s Helfer', 'Jürgens Helfer'],
  ['界'.repeat(40), '界'.repeat(35)],
  ['(((', ''],
  ['._- ...', ''],
  ['\u0301\u0302', ''],
  [`${'a'.repeat(34)}q\u0301`, 'a'.repeat(34)],
  ['\u0645\u064E'.repeat(20), '\u0645\u064E'.repeat(17)],
  ['x'.repeat(101), 'x'.repeat(35)],
  ['\u0301a', 'a'],
])('cleans the app name %j to %j', (typed, cleaned) => {
  expect(slackAppName(typed)).toBe(cleaned);
});

it('saves and links the same name', () => {
  const saved = configureSlackAppSchema.parse({
    appId: 'A1',
    clientId: '1.2',
    name: 'Here!',
    clientSecret: 'client',
    signingSecret: 'signing',
  });
  const manifest = nameSlackManifest(
    {
      display_information: { name: 'LibreChat' },
      features: { bot_user: { display_name: 'librechat' } },
    } as SlackWorkspaceManifest,
    'Here!',
  );
  const long = configureSlackAppSchema.parse({ ...saved, name: 'x'.repeat(101) });
  expect(long.name).toBe(slackAppName('x'.repeat(101)));
  expect(configureSlackAppSchema.safeParse({ ...saved, name: 'x'.repeat(201) }).success).toBe(
    false,
  );
  expect(slackBotHandle('Slack')).toBe('librechat_agent');
  expect(saved.name).toBe('Here');
  expect(manifest.display_information.name).toBe('Here');
  expect(manifest.features.bot_user.display_name).toBe('librechat_agent');
});
