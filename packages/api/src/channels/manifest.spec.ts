import { buildSlackChannelManifest, buildSlackWorkspaceManifest } from './manifest';

const binding = { name: 'Test Agent', tenantId: 'tenant-a', channelId: 'channel-a' };

const transports = ['socket_mode', 'webhook'] as const;

it.each(transports)('installs the DM capabilities consumed by the %s gateway', (transport) => {
  const manifest = buildSlackChannelManifest({
    ...binding,
    transport,
    gatewayUrl: 'https://gateway.example',
  });
  expect(manifest.oauth_config.scopes.bot).toContain('im:history');
  expect(manifest.oauth_config.scopes.bot).toContain('commands');
  expect(manifest.settings.event_subscriptions.bot_events).toContain('message.im');
  expect(manifest.settings.event_subscriptions.bot_events).toContain('app_home_opened');
  expect(manifest.features.app_home).toEqual({
    home_tab_enabled: true,
    messages_tab_enabled: true,
    messages_tab_read_only_enabled: false,
  });
  expect(manifest.features.slash_commands).toEqual([
    {
      command: '/agent',
      description: 'Switch or view your active LibreChat agent',
      usage_hint: '[agent name | reset]',
      ...(transport === 'webhook'
        ? { url: 'https://gateway.example/slack/commands/tenant-a/channel-a' }
        : {}),
    },
  ]);
});

it.each(transports)(
  'enables agent view, scope and native Stop by default, and omits them when disabled (%s)',
  (transport) => {
    const input = { ...binding, transport, gatewayUrl: 'https://gateway.example' };
    const plain = buildSlackChannelManifest({ ...input, nativeSessions: false });
    expect(plain.features).not.toHaveProperty('agent_view');
    expect(plain.oauth_config.scopes.bot).not.toContain('assistant:write');
    expect(plain.settings.event_subscriptions.bot_events).not.toContain('agent_session_stopped');
    expect(plain.settings.event_subscriptions.bot_events).not.toContain('assistant_thread_started');

    const sessions = buildSlackChannelManifest({ ...input, nativeSessions: true });
    expect(buildSlackChannelManifest(input)).toEqual(sessions);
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
    bot_events: [
      'app_home_opened',
      'app_mention',
      'message.im',
      'reaction_added',
      'reaction_removed',
      'agent_session_stopped',
    ],
  });
  expect(manifest.oauth_config.scopes.bot).toEqual([
    'app_mentions:read',
    'chat:write',
    'commands',
    'reactions:read',
    'reactions:write',
    'files:read',
    'files:write',
    'im:write',
    'im:history',
    'channels:history',
    'groups:history',
    'users:read',
    'assistant:write',
  ]);
  expect(manifest.features.shortcuts).toEqual([
    {
      name: 'Ask LibreChat',
      type: 'message',
      callback_id: 'librechat_ask',
      description: 'Ask your LibreChat agent about this message',
    },
    {
      name: 'Summarize thread',
      type: 'message',
      callback_id: 'librechat_summarize_thread',
      description: 'Summarize this Slack thread with your LibreChat agent',
    },
  ]);
  expect(JSON.stringify(manifest)).not.toMatch(/users:read\.email|user_scope/);
});

it('includes the Slack email scope only when verified link matching is enabled', () => {
  expect(buildSlackChannelManifest(binding).oauth_config.scopes.bot).not.toContain(
    'users:read.email',
  );
  expect(
    buildSlackChannelManifest({ ...binding, requireSlackLinkEmailMatch: true }).oauth_config.scopes
      .bot,
  ).toContain('users:read.email');
  const redirectUri = 'https://chat.example/api/channels/slack/oauth/callback';
  expect(buildSlackWorkspaceManifest({ redirectUri }).oauth_config.scopes.bot).not.toContain(
    'users:read.email',
  );
  expect(
    buildSlackWorkspaceManifest({ redirectUri, requireSlackLinkEmailMatch: true }).oauth_config
      .scopes.bot,
  ).toContain('users:read.email');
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

describe('buildSlackWorkspaceManifest', () => {
  const redirectUri = 'https://chat.example/api/channels/workspaces/oauth/callback';

  it('builds a pre-creation manifest with OAuth redirect, bot scopes, and no webhook URLs', () => {
    const manifest = buildSlackWorkspaceManifest({ redirectUri });
    expect(manifest).toEqual({
      display_information: { name: 'LibreChat' },
      features: {
        bot_user: { display_name: 'librechat' },
        agent_view: { agent_description: 'LibreChat' },
        app_home: {
          home_tab_enabled: true,
          messages_tab_enabled: true,
          messages_tab_read_only_enabled: false,
        },
      },
      oauth_config: {
        redirect_urls: [redirectUri],
        scopes: {
          bot: [
            'app_mentions:read',
            'chat:write',
            'commands',
            'reactions:read',
            'reactions:write',
            'files:read',
            'files:write',
            'im:write',
            'im:history',
            'channels:history',
            'groups:history',
            'users:read',
            'assistant:write',
            'channels:read',
            'groups:read',
          ],
        },
      },
      settings: {
        socket_mode_enabled: false,
        org_deploy_enabled: false,
        token_rotation_enabled: false,
      },
    });
  });

  it('includes agent_view and assistant:write only when nativeSessions is enabled', () => {
    const enabled = buildSlackWorkspaceManifest({
      name: 'Support Bot',
      redirectUri,
      nativeSessions: true,
    });
    expect(enabled.features.agent_view).toEqual({ agent_description: 'Support Bot' });
    expect(enabled.oauth_config.scopes.bot).toContain('assistant:write');
    const disabled = buildSlackWorkspaceManifest({
      name: 'Support Bot',
      redirectUri,
      nativeSessions: false,
    });
    expect(disabled.features.agent_view).toBeUndefined();
    expect(disabled.oauth_config.scopes.bot).not.toContain('assistant:write');
  });

  it('includes tenant/app webhook URLs and lifecycle events when appId is supplied', () => {
    const manifest = buildSlackWorkspaceManifest({
      redirectUri,
      tenantId: 'org-a',
      appId: 'A123',
      eventsBaseUrl: 'https://gateway.example/slack/events/',
      interactionsBaseUrl: 'https://gateway.example/slack/interactions/',
      commandsBaseUrl: 'https://gateway.example/slack/commands/',
      nativeSessions: true,
    });
    expect(manifest.features.slash_commands).toEqual([
      {
        command: '/agent',
        description: 'Switch or view your active LibreChat agent',
        usage_hint: '[agent name | reset]',
        url: 'https://gateway.example/slack/commands/org-a/A123',
      },
    ]);
    expect(manifest.features.shortcuts).toEqual([
      {
        name: 'Ask LibreChat',
        type: 'message',
        callback_id: 'librechat_ask',
        description: 'Ask your LibreChat agent about this message',
      },
      {
        name: 'Summarize thread',
        type: 'message',
        callback_id: 'librechat_summarize_thread',
        description: 'Summarize this Slack thread with your LibreChat agent',
      },
    ]);
    expect(manifest.settings.event_subscriptions).toEqual({
      bot_events: [
        'app_home_opened',
        'app_mention',
        'message.im',
        'reaction_added',
        'reaction_removed',
        'agent_session_stopped',
        'app_uninstalled',
        'tokens_revoked',
      ],
      request_url: 'https://gateway.example/slack/events/org-a/A123',
    });
    expect(manifest.settings.interactivity).toEqual({
      is_enabled: true,
      request_url: 'https://gateway.example/slack/interactions/org-a/A123',
    });
  });

  it('rejects untrusted redirect or webhook URLs', () => {
    expect(() =>
      buildSlackWorkspaceManifest({ redirectUri: 'http://chat.example/callback' }),
    ).toThrow();
    expect(() =>
      buildSlackWorkspaceManifest({
        redirectUri,
        tenantId: 'org-a',
        appId: 'A123',
        eventsBaseUrl: 'http://gateway.example/slack/events',
        interactionsBaseUrl: 'https://gateway.example/slack/interactions',
      }),
    ).toThrow();
  });
});
