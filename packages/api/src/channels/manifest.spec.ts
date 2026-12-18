import { buildSlackChannelManifest } from './manifest';

const binding = { name: 'Test Agent', tenantId: 'tenant-a', channelId: 'channel-a' };

const transports = ['socket_mode', 'webhook'] as const;

it.each(transports)('installs the DM capabilities consumed by the %s gateway', (transport) => {
  const manifest = buildSlackChannelManifest({
    ...binding,
    transport,
    gatewayUrl: 'https://gateway.example',
  });
  expect(manifest.oauth_config.scopes.bot).toContain('im:history');
  expect(manifest.settings.event_subscriptions.bot_events).toContain('message.im');
  expect(manifest.features.app_home).toEqual({
    messages_tab_enabled: true,
    messages_tab_read_only_enabled: false,
  });
});

it.each(transports)(
  'makes the bot an agent with its scope and native Stop only with native sessions (%s)',
  (transport) => {
    const input = { ...binding, transport, gatewayUrl: 'https://gateway.example' };
    const plain = buildSlackChannelManifest({ ...input, nativeSessions: false });
    expect(plain.features).not.toHaveProperty('agent_view');
    expect(plain.oauth_config.scopes.bot).not.toContain('assistant:write');
    expect(plain.settings.event_subscriptions.bot_events).not.toContain('agent_session_stopped');
    expect(buildSlackChannelManifest(input)).toEqual(plain);

    const sessions = buildSlackChannelManifest({ ...input, nativeSessions: true });
    expect(sessions.features.agent_view).toEqual({ agent_description: 'Test Agent' });
    expect(sessions.oauth_config.scopes.bot).toEqual([
      ...plain.oauth_config.scopes.bot,
      'assistant:write',
    ]);
    expect(sessions.settings.event_subscriptions.bot_events).toEqual([
      ...plain.settings.event_subscriptions.bot_events,
      'agent_session_stopped',
    ]);
  },
);

it('produces valid Slack display and bot names for long, Unicode and punctuated Agent titles', () => {
  for (const name of ['An Agent With Spaces!', '界'.repeat(100), 'x'.repeat(100), '   ']) {
    const manifest = buildSlackChannelManifest({ ...binding, name });
    expect([...manifest.display_information.name].length).toBeGreaterThan(0);
    expect([...manifest.display_information.name].length).toBeLessThanOrEqual(35);
    expect(manifest.features.bot_user.display_name).toMatch(/^[a-z0-9._-]{1,80}$/);
  }
});

it('keeps internal underscores and trims trailing underscores before limiting the bot name', () => {
  const underscores = '_'.repeat(50_000);
  const internal = buildSlackChannelManifest({ ...binding, name: 'x' + underscores + 'z' });
  expect(internal.features.bot_user.display_name).toBe('x' + '_'.repeat(79));
  const trailing = buildSlackChannelManifest({ ...binding, name: 'x' + underscores });
  expect(trailing.features.bot_user.display_name).toBe('x');
});

it('truncates the visible title at code point boundaries', () => {
  const manifest = buildSlackChannelManifest({
    ...binding,
    name: '🐙'.repeat(301),
    nativeSessions: true,
  });
  expect(manifest.display_information.name).toBe('🐙'.repeat(35));
  expect(manifest.features.agent_view?.agent_description).toBe('🐙'.repeat(300));
});

it('declares only bot capabilities used by channels, without public ingress in Socket Mode', () => {
  const manifest = buildSlackChannelManifest(binding);
  expect(manifest.settings.socket_mode_enabled).toBe(true);
  expect(manifest.settings.interactivity).toEqual({ is_enabled: true });
  expect(manifest.settings.event_subscriptions).toEqual({
    bot_events: ['app_mention', 'message.im', 'reaction_added', 'reaction_removed'],
  });
  expect(manifest.oauth_config.scopes.bot).toEqual([
    'app_mentions:read',
    'chat:write',
    'reactions:read',
    'reactions:write',
    'files:write',
    'im:write',
    'im:history',
  ]);
  expect(JSON.stringify(manifest)).not.toMatch(/users:read|channels:history|user_scope/);
});

it('binds both signed HTTP routes to the same exact configured channel', () => {
  const manifest = buildSlackChannelManifest({
    ...binding,
    transport: 'webhook',
    gatewayUrl: 'https://gateway.example/base/',
  });
  expect(manifest.settings.socket_mode_enabled).toBe(false);
  expect(manifest.settings.event_subscriptions.request_url).toBe(
    'https://gateway.example/base/slack/events/tenant-a/channel-a',
  );
  expect(manifest.settings.interactivity.request_url).toBe(
    'https://gateway.example/base/slack/interactions/tenant-a/channel-a',
  );
});

it.each([
  undefined,
  'http://gateway.example',
  'https://user:pass@gateway.example',
  'https://gateway.example?token=secret',
  'https://gateway.example#fragment',
])('rejects unsafe or absent webhook URL %s', (gatewayUrl) => {
  expect(() =>
    buildSlackChannelManifest({ ...binding, transport: 'webhook', gatewayUrl }),
  ).toThrow();
});
