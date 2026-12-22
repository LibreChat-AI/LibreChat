import { Keyv } from 'keyv';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type {
  DiscordProviderClient,
  DiscordProviderConfig,
  DiscordMetadataCache,
  ExchangeDiscordGuild,
} from './client';
import { createDiscordProviderClient } from './client';

const applicationId = '123456789012345678';
const botUserId = '123456789012345679';
const guildId = '123456789012345680';
const publicKey = 'a'.repeat(64);
const botToken = 'private-bot-token';
const clientSecret = 'private-client-secret';
const accessToken = 'private-oauth-user-token';
const expected = { applicationId, botUserId, publicKey, name: 'Bot' };
const configuration = {
  redirectUri: 'https://chat.example/api/channels/discord/oauth/callback',
  requestTimeoutMs: 1000,
  maxResponseBytes: 8192,
  botPermissions: '274877975552',
};
let payloads: Record<string, unknown>;
let overrides: Map<string, () => Response | Promise<Response>>;
let fetchProvider: jest.Mock<Promise<Response>, [string, RequestInit]>;
let client: DiscordProviderClient;
const exchange = (): ExchangeDiscordGuild => ({
  application: expected,
  botToken,
  clientSecret,
  code: 'one-time-code',
  issuer: 'https://discord.com',
});
const appPayload = () => ({
  id: applicationId,
  name: 'Bot',
  bot: { id: botUserId, bot: true },
  verify_key: publicKey,
  bot_require_code_grant: true,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const makeClient = (config = configuration) =>
  createDiscordProviderClient({ config, fetch: fetchProvider });

beforeEach(() => {
  payloads = {
    '/applications/@me': appPayload(),
    '/users/@me': { id: botUserId, bot: true },
    '/oauth2/token': {
      access_token: accessToken,
      token_type: 'Bearer',
      scope: 'guilds',
      guild: { id: guildId, name: 'Grant guild' },
      refresh_token: 'private-unused-refresh-token',
      expires_in: 604800,
    },
    '/oauth2/@me': {
      application: { id: applicationId },
      scopes: ['guilds'],
    },
    '/users/@me/guilds?limit=200': [{ id: guildId, owner: false, permissions: '32' }],
    [`/guilds/${guildId}`]: { id: guildId, name: 'Verified guild' },
  };
  overrides = new Map();
  fetchProvider = jest.fn<Promise<Response>, [string, RequestInit]>(async (url: string) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace('/api/v10', '') + parsed.search;
    const override = overrides.get(path);
    if (override) return override();
    if (!(path in payloads)) throw new Error(`Unexpected path ${path}`);
    return json(payloads[path]);
  });
  client = makeClient();
});

it('verifies authoritative application, bot and public key without returning credentials', async () => {
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: true,
    value: expected,
  });
  expect(fetchProvider).toHaveBeenCalledWith(
    'https://discord.com/api/v10/applications/@me',
    expect.objectContaining({
      headers: { Authorization: `Bot ${botToken}` },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    }),
    applicationId,
  );
  expect(fetchProvider).toHaveBeenCalledWith(
    'https://discord.com/api/v10/users/@me',
    expect.objectContaining({ headers: { Authorization: `Bot ${botToken}` } }),
    applicationId,
  );
});

it('verifies bot identity when the optional application bot expansion is absent', async () => {
  payloads['/applications/@me'] = { ...appPayload(), bot: undefined };
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: true,
    value: expected,
  });
  expect(await client.exchangeGuild(exchange())).toEqual({
    ok: true,
    value: { application: expected, guildId, guildName: 'Verified guild' },
  });
  expect(
    await client.verifyApplication({ applicationId, botToken, expectedBotUserId: '999' }),
  ).toEqual({ ok: false, error: { code: 'application_changed' } });
});

it('rejects an application bot expansion that differs from the authenticated bot', async () => {
  payloads['/applications/@me'] = { ...appPayload(), bot: { id: '999', bot: true } };
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'application_changed' },
  });
});

it.each([{ id: botUserId, bot: false }, { id: botUserId }, { id: 123, bot: true }])(
  'rejects an unverified authenticated bot identity %p',
  async (bot) => {
    payloads['/users/@me'] = bot;
    expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
      ok: false,
      error: { code: 'malformed_response' },
    });
  },
);

it.each(['application', 'bot', 'key'])('rejects a mismatched %s identity', async (kind) => {
  const input = {
    applicationId,
    botToken,
    expectedBotUserId: botUserId,
    expectedPublicKey: publicKey,
  };
  if (kind === 'application') input.applicationId = '999';
  if (kind === 'bot') input.expectedBotUserId = '999';
  if (kind === 'key') input.expectedPublicKey = 'b'.repeat(64);
  expect(await client.verifyApplication(input)).toEqual({
    ok: false,
    error: { code: 'application_changed' },
  });
});

it('requires the code grant installation setting', async () => {
  payloads['/applications/@me'] = { ...appPayload(), bot_require_code_grant: false };
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'unsupported_installation' },
  });
  expect(await client.exchangeGuild(exchange())).toEqual({
    ok: false,
    error: { code: 'unsupported_installation' },
  });
  expect(fetchProvider.mock.calls.every(([url]) => !url.endsWith('/oauth2/token'))).toBe(true);
});

it.each([
  { ...appPayload(), bot: { id: botUserId, bot: false } },
  { ...appPayload(), verify_key: 'invalid' },
  { ...appPayload(), id: 123 },
])('rejects malformed bot application metadata', async (payload) => {
  payloads['/applications/@me'] = payload;
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'malformed_response' },
  });
});

it('constructs a guild-only authorization URL with minimal user scope and bound reconnect selection', () => {
  const result = client.authorizationURL({ applicationId, state: 's'.repeat(43), guildId });
  if (!result.ok) throw new Error(result.error.code);
  const url = new URL(result.value);
  expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: applicationId,
    response_type: 'code',
    redirect_uri: configuration.redirectUri,
    scope: 'bot applications.commands guilds',
    state: 's'.repeat(43),
    integration_type: '0',
    permissions: configuration.botPermissions,
    guild_id: guildId,
    disable_guild_select: 'true',
  });
  expect(result.value).not.toContain(clientSecret);
  expect(result.value).not.toContain(botToken);
});

it('verifies guilds with many roles and emoji using the configured default body limit', async () => {
  const full = {
    id: guildId,
    name: 'Large guild',
    roles: Array.from({ length: 250 }, (_, i) => ({
      id: String(i + 1),
      name: 'r'.repeat(100),
      permissions: '274877975552',
    })),
    emojis: Array.from({ length: 250 }, (_, i) => ({
      id: String(i + 1),
      name: 'emoji',
      roles: Array.from({ length: 12 }, (_, j) => String(BigInt(guildId) + BigInt(j))),
    })),
  };
  payloads[`/guilds/${guildId}`] = full;
  Object.assign(payloads['/oauth2/token'] as object, { guild: full });
  const { maxResponseBytes } = discordChannelConfigSchema.parse({});
  expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(65536);
  await expect(
    makeClient({ ...configuration, maxResponseBytes }).exchangeGuild(exchange()),
  ).resolves.toMatchObject({
    ok: true,
    value: { guildId, guildName: full.name },
  });
});

it('ignores a forged callback guild hint and returns only verified metadata', async () => {
  const result = await client.exchangeGuild(
    Object.assign(exchange(), { callbackGuildId: '999', permissions: '8' }),
  );
  expect(result).toEqual({
    ok: true,
    value: { application: expected, guildId, guildName: 'Verified guild' },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-|refresh_token|access_token/);
  expect(fetchProvider.mock.calls.map(([url]) => url)).not.toContain(
    'https://discord.com/api/v10/guilds/999',
  );
  const request = fetchProvider.mock.calls.find(([url]) => url.endsWith('/oauth2/token'))![1];
  expect(request.method).toBe('POST');
  expect(request.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' });
  expect(Object.fromEntries(new URLSearchParams(String(request.body)))).toEqual({
    grant_type: 'authorization_code',
    code: 'one-time-code',
    client_id: applicationId,
    client_secret: clientSecret,
    redirect_uri: configuration.redirectUri,
  });
  expect(fetchProvider.mock.calls.every(([, init]) => init.redirect === 'error')).toBe(true);
  expect(fetchProvider.mock.calls.every(([, init]) => init.cache === 'no-store')).toBe(true);
});

it.each([
  ['guilds', ['guilds']],
  ['guilds', ['bot', 'applications.commands', 'guilds']],
  ['bot applications.commands guilds', ['guilds']],
  ['bot guilds', ['applications.commands', 'guilds']],
])(
  'accepts user scopes %s independently of installation scopes',
  async (scope, authorizationScopes) => {
    payloads['/oauth2/token'] = {
      access_token: accessToken,
      token_type: 'Bearer',
      scope,
      guild: { id: guildId, name: 'Grant guild' },
    };
    payloads['/oauth2/@me'] = { application: { id: applicationId }, scopes: authorizationScopes };
    expect(await client.exchangeGuild(exchange())).toEqual({
      ok: true,
      value: { application: expected, guildId, guildName: 'Verified guild' },
    });
    expect(fetchProvider).toHaveBeenCalledWith(
      `https://discord.com/api/v10/guilds/${guildId}`,
      expect.objectContaining({ headers: { Authorization: `Bot ${botToken}` } }),
      applicationId,
    );
  },
);

it.each(['https://attacker.example', '', 'https://discord.com/'])(
  'rejects issuer %s before network work',
  async (issuer) => {
    expect(await client.exchangeGuild({ ...exchange(), issuer })).toEqual({
      ok: false,
      error: { code: 'invalid_grant' },
    });
    expect(fetchProvider).not.toHaveBeenCalled();
  },
);

it('rejects a grant for another trusted reconnect guild', async () => {
  expect(await client.exchangeGuild({ ...exchange(), expectedGuildId: '999' })).toEqual({
    ok: false,
    error: { code: 'guild_changed' },
  });
});

it.each([
  { access_token: accessToken, token_type: 'Bearer', scope: 'guilds' },
  {
    access_token: accessToken,
    token_type: 'Bot',
    scope: 'bot applications.commands guilds',
    guild: { id: guildId, name: 'Guild' },
  },
  {
    access_token: accessToken,
    token_type: 'Bearer',
    scope: 'bot applications.commands',
    guild: { id: guildId, name: 'Guild' },
  },
])('rejects unsupported or incomplete grant responses', async (grant) => {
  payloads['/oauth2/token'] = grant;
  const result = await client.exchangeGuild(exchange());
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain(accessToken);
});

it.each([
  { application: { id: '999' }, scopes: ['bot', 'applications.commands', 'guilds'] },
  { application: { id: applicationId }, scopes: ['bot'] },
])(
  'binds the returned OAuth token to the expected application and scopes',
  async (authorization) => {
    payloads['/oauth2/@me'] = authorization;
    expect(await client.exchangeGuild(exchange())).toEqual({
      ok: false,
      error: { code: 'invalid_grant' },
    });
  },
);

it.each(['8', '32', '40'])(
  'accepts effective administrative guild permissions %s',
  async (permission) => {
    payloads['/users/@me/guilds?limit=200'] = [
      { id: guildId, owner: false, permissions: permission },
    ];
    expect((await client.exchangeGuild(exchange())).ok).toBe(true);
  },
);

it('accepts guild ownership without additional permission bits', async () => {
  payloads['/users/@me/guilds?limit=200'] = [{ id: guildId, owner: true, permissions: '0' }];
  expect((await client.exchangeGuild(exchange())).ok).toBe(true);
});

it.each([
  { guilds: [] },
  { guilds: [{ id: '999', owner: true, permissions: '8' }] },
  { guilds: [{ id: guildId, owner: false, permissions: '1024' }] },
])(
  'rejects an installer without effective management rights in the granted guild',
  async ({ guilds }) => {
    payloads['/users/@me/guilds?limit=200'] = guilds;
    expect(await client.exchangeGuild(exchange())).toEqual({
      ok: false,
      error: { code: 'missing_permissions' },
    });
    expect(fetchProvider.mock.calls.some(([url]) => url.includes(`/guilds/${guildId}`))).toBe(
      false,
    );
  },
);

it('requires bot access to the exact guild', async () => {
  payloads[`/guilds/${guildId}`] = { id: '999', name: 'Foreign' };
  expect(await client.exchangeGuild(exchange())).toEqual({
    ok: false,
    error: { code: 'guild_changed' },
  });
  overrides.set(`/guilds/${guildId}`, () => json({ message: 'private provider diagnostic' }, 403));
  expect(await client.exchangeGuild(exchange())).toEqual({
    ok: false,
    error: { code: 'provider_refused' },
  });
});

it.each([
  [400, 'provider_refused'],
  [401, 'provider_refused'],
  [429, 'rate_limited'],
  [503, 'provider_unavailable'],
])('maps HTTP %s to a safe code', async (status, code) => {
  overrides.set('/applications/@me', () =>
    json({ message: `private diagnostic ${botToken}` }, Number(status)),
  );
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code },
  });
});

it('refuses redirects and suppresses sensitive fetch exceptions', async () => {
  overrides.set(
    '/applications/@me',
    () => new Response(null, { status: 302, headers: { location: 'https://attacker.example' } }),
  );
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'provider_refused' },
  });
  fetchProvider.mockRejectedValueOnce(new Error(`fetch refused redirect ${botToken}`));
  expect(await client.verifyApplication({ applicationId, botToken, fresh: true })).toEqual({
    ok: false,
    error: { code: 'provider_unavailable' },
  });
});

it('rejects malformed JSON and an empty response', async () => {
  overrides.set('/applications/@me', () => new Response(`private ${botToken}`));
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'malformed_response' },
  });
  overrides.set('/applications/@me', () => new Response(null));
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'malformed_response' },
  });
});

it('bounds streamed response bytes and cancels the reader', async () => {
  const cancel = jest.fn();
  overrides.set(
    '/applications/@me',
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(9000));
          },
          cancel,
        }),
      ),
  );
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'response_too_large' },
  });
  expect(cancel).toHaveBeenCalled();
});

it('rejects excessive declared content length before parsing the body', async () => {
  overrides.set(
    '/applications/@me',
    () => new Response('{}', { headers: { 'content-length': '999999' } }),
  );
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'response_too_large' },
  });
});

it('bounds a stalled fetch even when the injected transport ignores abort', async () => {
  fetchProvider.mockImplementationOnce(() => new Promise(() => {}));
  client = makeClient({ ...configuration, requestTimeoutMs: 10 });
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'timeout' },
  });
  expect(fetchProvider.mock.calls[0][1].signal?.aborted).toBe(true);
});

it('bounds body reads and cancels stalled streams', async () => {
  const cancel = jest.fn();
  overrides.set('/applications/@me', () => new Response(new ReadableStream({ cancel })));
  client = makeClient({ ...configuration, requestTimeoutMs: 10 });
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'timeout' },
  });
  expect(cancel).toHaveBeenCalled();
});

it('rejects unsafe configuration and invalid input without calling Discord', async () => {
  expect(() => makeClient({ ...configuration, redirectUri: 'http://attacker.example' })).toThrow(
    TypeError,
  );
  expect(() =>
    makeClient({ ...configuration, redirectUri: 'https://user:secret@chat.example/callback' }),
  ).toThrow(TypeError);
  expect(() => makeClient({ ...configuration, requestTimeoutMs: 0 })).toThrow(TypeError);
  expect(() => makeClient({ ...configuration, maxResponseBytes: 0 })).toThrow(TypeError);
  expect(() => makeClient({ ...configuration, botPermissions: '-1' })).toThrow(TypeError);
  expect(await client.verifyApplication({ applicationId: '0', botToken })).toEqual({
    ok: false,
    error: { code: 'invalid_input' },
  });
  expect(await client.verifyApplication({ applicationId, botToken: 'token\r\ninjected' })).toEqual({
    ok: false,
    error: { code: 'invalid_input' },
  });
  expect(client.authorizationURL({ applicationId, state: 'bad-state' })).toEqual({
    ok: false,
    error: { code: 'invalid_input' },
  });
  expect(fetchProvider).not.toHaveBeenCalled();
});

it.each(['token\0suffix', 'token with spaces', 'token\u007f'])(
  'rejects an invalid credential before performing I/O',
  async (value) => {
    await expect(client.verifyApplication({ applicationId, botToken: value })).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_input' },
    });
    expect(fetchProvider).not.toHaveBeenCalled();
  },
);

it('suppresses bearer authentication failures and never publishes unverified guild metadata', async () => {
  overrides.set('/oauth2/@me', () => json({ detail: accessToken }, 403));
  const result = await client.exchangeGuild(exchange());
  expect(result).toEqual({ ok: false, error: { code: 'provider_refused' } });
  expect(fetchProvider.mock.calls.map(([url]) => url)).not.toContain(
    'https://discord.com/api/v10/guilds/' + guildId,
  );
});

it('rejects a refused one-time code without continuing installation or exposing diagnostics', async () => {
  overrides.set('/oauth2/token', () =>
    json({ error: 'invalid_grant', error_description: `private ${clientSecret}` }, 400),
  );
  expect(await client.exchangeGuild(exchange())).toEqual({
    ok: false,
    error: { code: 'provider_refused' },
  });
  expect(fetchProvider.mock.calls.map(([url]) => url)).toEqual([
    'https://discord.com/api/v10/applications/@me',
    'https://discord.com/api/v10/users/@me',
    'https://discord.com/api/v10/oauth2/token',
  ]);
});

it('cancels responses that arrive after an uncooperative transport times out', async () => {
  let deliver: (response: Response) => void = () => {};
  fetchProvider.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  client = makeClient({ ...configuration, requestTimeoutMs: 10 });
  expect(await client.verifyApplication({ applicationId, botToken })).toEqual({
    ok: false,
    error: { code: 'timeout' },
  });
  const cancel = jest.fn();
  deliver(new Response(new ReadableStream({ cancel })));
  await Promise.resolve();
  expect(cancel).toHaveBeenCalled();
});

it.each([
  ['1024', ['SEND_MESSAGES', 'READ_MESSAGE_HISTORY']],
  ['3072', ['READ_MESSAGE_HISTORY']],
  ['68608', []],
  ['8', []],
  ['0', null],
  ['67584', null],
])(
  'computes effective channel permissions %s from guild roles and overwrites',
  async (mask, missingNativePermissions) => {
    const channelId = '123456789012345681';
    const roleId = '123456789012345690';
    payloads[`/channels/${channelId}`] = {
      id: channelId,
      guild_id: guildId,
      type: 0,
      permission_overwrites: [],
    };
    payloads[`/guilds/${guildId}`] = {
      id: guildId,
      name: 'Guild',
      owner_id: '123456789012345699',
      roles: [
        { id: guildId, permissions: '0' },
        { id: roleId, permissions: mask },
      ],
    };
    payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [roleId] };
    expect(
      await client.inspectChannel({ application: expected, guildId, channelId, botToken }),
    ).toEqual(
      missingNativePermissions
        ? { ok: true, value: { channelId, missingNativePermissions } }
        : { ok: false, error: { code: 'missing_permissions' } },
    );
  },
);

it('applies Discord overwrite precedence and administrator or owner bypasses', async () => {
  const channelId = '123456789012345681';
  const roleA = '123456789012345691';
  const roleB = '123456789012345692';
  payloads[`/guilds/${guildId}`] = {
    id: guildId,
    name: 'Guild',
    owner_id: '123456789012345699',
    roles: [
      { id: guildId, permissions: '1024' },
      { id: roleA, permissions: '0' },
      { id: roleB, permissions: '0' },
    ],
  };
  payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [roleA, roleB] };
  // @everyone denies VIEW_CHANNEL; roleA denies and roleB allows -> role allow wins; member deny overrides role allow.
  payloads[`/channels/${channelId}`] = {
    id: channelId,
    guild_id: guildId,
    type: 0,
    permission_overwrites: [
      { id: guildId, type: 0, allow: '0', deny: '1024' },
      { id: roleA, type: 0, allow: '0', deny: '1024' },
      { id: roleB, type: 0, allow: '1024', deny: '0' },
      { id: botUserId, type: 1, allow: '0', deny: '1024' },
    ],
  };
  await expect(
    client.inspectChannel({ application: expected, guildId, channelId, botToken }),
  ).resolves.toEqual({ ok: false, error: { code: 'missing_permissions' } });

  // Removing member deny lets roleB allow restore VIEW_CHANNEL.
  payloads[`/channels/${channelId}`] = {
    id: channelId,
    guild_id: guildId,
    type: 0,
    permission_overwrites: [
      { id: guildId, type: 0, allow: '0', deny: '1024' },
      { id: roleA, type: 0, allow: '0', deny: '1024' },
      { id: roleB, type: 0, allow: '1024', deny: '0' },
    ],
  };
  await expect(
    client.inspectChannel({ application: expected, guildId, channelId, botToken }),
  ).resolves.toEqual({
    ok: true,
    value: { channelId, missingNativePermissions: ['SEND_MESSAGES', 'READ_MESSAGE_HISTORY'] },
  });

  // Administrator on a guild role bypasses explicit member deny overwrites.
  payloads[`/guilds/${guildId}`] = {
    id: guildId,
    name: 'Guild',
    owner_id: '123456789012345699',
    roles: [
      { id: guildId, permissions: '0' },
      { id: roleA, permissions: '8' },
    ],
  };
  payloads[`/channels/${channelId}`] = {
    id: channelId,
    guild_id: guildId,
    type: 0,
    permission_overwrites: [{ id: botUserId, type: 1, allow: '0', deny: '68608' }],
  };
  await expect(
    client.inspectChannel({ application: expected, guildId, channelId, botToken }),
  ).resolves.toEqual({ ok: true, value: { channelId, missingNativePermissions: [] } });
});

it.each([
  [0, '123456789012345682', 'guild_changed'],
  [2, guildId, 'unsupported_channel'],
])('rejects channel type %s in guild %s', async (type, actualGuild, code) => {
  const channelId = '123456789012345681';
  payloads[`/channels/${channelId}`] = { id: channelId, guild_id: actualGuild, type };
  payloads[`/guilds/${guildId}`] = {
    id: guildId,
    name: 'Guild',
    owner_id: '123456789012345699',
    roles: [{ id: guildId, permissions: '1024' }],
  };
  payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [] };
  await expect(
    client.inspectChannel({ application: expected, guildId, channelId, botToken }),
  ).resolves.toEqual({ ok: false, error: { code } });
});

it('parses a real-shaped Discord v10 global command listing containing nullable fields and unrelated commands', async () => {
  payloads[`/applications/${applicationId}/commands?with_localizations=true`] = [
    {
      id: '100',
      application_id: applicationId,
      version: '1000000000000000001',
      default_member_permissions: null,
      type: 1,
      name: 'link',
      name_localizations: null,
      description: 'Connect your LibreChat account to this channel',
      description_localizations: null,
      dm_permission: false,
      contexts: [0],
      integration_types: [0],
      nsfw: false,
      default_permission: null,
    },
    {
      id: '200',
      application_id: applicationId,
      version: '1000000000000000002',
      default_member_permissions: null,
      type: 2,
      name: 'Inspect User',
      description: '',
      contexts: null,
      integration_types: null,
      nsfw: null,
      options: null,
      default_permission: null,
      handler: 1,
    },
  ];
  const result = await client.commands(applicationId, botToken);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('Expected ok');
  expect(result.value).toHaveLength(2);
  expect(result.value[0]).toMatchObject({
    id: '100',
    name: 'link',
    default_permission: true,
    nsfw: false,
    options: [],
  });
  expect(result.value[1]).toMatchObject({
    id: '200',
    type: 2,
    name: 'Inspect User',
    default_permission: true,
    nsfw: false,
    options: [],
  });
});

it('checks the linked member’s resolved channel permissions before returning a name', async () => {
  const memberId = '104';
  const channelId = '105';
  const botRole = '106';
  const memberRole = '107';
  const input = { application: expected, guildId, channelId, botToken, memberId };
  payloads[`/channels/${channelId}`] = {
    id: channelId,
    guild_id: guildId,
    type: 0,
    name: 'private',
    permission_overwrites: [
      { id: guildId, type: 0, allow: '0', deny: '1024' },
      { id: botRole, type: 0, allow: '1024', deny: '0' },
      { id: memberRole, type: 0, allow: '1024', deny: '0' },
    ],
  };
  payloads[`/guilds/${guildId}`] = {
    id: guildId,
    name: 'Guild',
    owner_id: '108',
    roles: [
      { id: guildId, permissions: '1024' },
      { id: botRole, permissions: '0' },
      { id: memberRole, permissions: '0' },
    ],
  };
  payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [botRole] };
  payloads[`/guilds/${guildId}/members/${memberId}`] = { roles: [] };
  expect(await client.inspectChannel(input)).toMatchObject({
    ok: false,
    error: { code: 'missing_permissions' },
  });
  payloads[`/guilds/${guildId}/members/${memberId}`] = { roles: [memberRole] };
  expect(await client.inspectChannel(input)).toMatchObject({
    ok: true,
    value: { name: 'private' },
  });
});

it('returns a trimmed channel name during bot inspection and omits blank or null names', async () => {
  const channelId = '109';
  payloads[`/guilds/${guildId}`] = {
    id: guildId,
    name: 'Guild',
    owner_id: '108',
    roles: [{ id: guildId, permissions: '1024' }],
  };
  payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [] };
  payloads[`/channels/${channelId}`] = {
    id: channelId,
    guild_id: guildId,
    type: 0,
    name: ' librechat ',
  };
  await expect(
    client.inspectChannel({ application: expected, guildId, channelId, botToken }),
  ).resolves.toEqual({
    ok: true,
    value: {
      channelId,
      name: 'librechat',
      missingNativePermissions: ['SEND_MESSAGES', 'READ_MESSAGE_HISTORY'],
    },
  });
  for (const name of [null, '   ']) {
    payloads[`/channels/${channelId}`] = { id: channelId, guild_id: guildId, type: 0, name };
    await expect(
      client.inspectChannel({ application: expected, guildId, channelId, botToken }),
    ).resolves.toEqual({
      ok: true,
      value: {
        channelId,
        missingNativePermissions: ['SEND_MESSAGES', 'READ_MESSAGE_HISTORY'],
      },
    });
  }
});

describe('metadata cache', () => {
  const channelId = '110';
  const input = { application: expected, guildId, channelId, botToken };
  const cached = { ...configuration, metadataCacheMs: 45_000 };
  const calls = (path: string) =>
    fetchProvider.mock.calls.filter(([url]) => url === `https://discord.com/api/v10${path}`).length;
  const withCache = (cache: DiscordMetadataCache, config: DiscordProviderConfig = cached) =>
    createDiscordProviderClient({ config, fetch: fetchProvider, cache });

  beforeEach(() => {
    payloads[`/guilds/${guildId}`] = {
      id: guildId,
      name: 'Guild',
      owner_id: '108',
      roles: [{ id: guildId, permissions: '1024' }],
    };
    payloads[`/guilds/${guildId}/members/${botUserId}`] = { roles: [], user: { username: 'bot' } };
    payloads[`/channels/${channelId}`] = { id: channelId, guild_id: guildId, type: 0, name: 'x' };
  });

  afterEach(() => jest.restoreAllMocks());

  it('serves a repeated read-only inspection from the cache', async () => {
    const provider = withCache(new Keyv());
    const first = await provider.inspectChannel(input);
    expect(fetchProvider).toHaveBeenCalledTimes(5);
    expect(await provider.inspectChannel(input)).toEqual(first);
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual({
      ok: true,
      value: expected,
    });
    expect(fetchProvider).toHaveBeenCalledTimes(5);
  });

  it('bypasses cached values for fresh reads and refreshes them', async () => {
    const provider = withCache(new Keyv());
    await provider.inspectChannel(input);
    payloads[`/channels/${channelId}`] = { id: channelId, guild_id: guildId, type: 2 };
    expect(await provider.inspectChannel({ ...input, fresh: true })).toEqual({
      ok: false,
      error: { code: 'unsupported_channel' },
    });
    expect(fetchProvider).toHaveBeenCalledTimes(10);
    expect(await provider.inspectChannel(input)).toEqual({
      ok: false,
      error: { code: 'unsupported_channel' },
    });
    await provider.verifyApplication({ applicationId, botToken, fresh: true });
    expect(calls('/applications/@me')).toBe(3);
    expect(calls(`/channels/${channelId}`)).toBe(2);
  });

  it('expires entries after the configured lifetime', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const provider = withCache(new Keyv());
    await provider.verifyApplication({ applicationId, botToken });
    now += 44_999;
    await provider.verifyApplication({ applicationId, botToken });
    expect(calls('/applications/@me')).toBe(1);
    now += 2;
    await provider.verifyApplication({ applicationId, botToken });
    expect(calls('/applications/@me')).toBe(2);
  });

  it('keeps entries apart per bot token and never stores a credential', async () => {
    const set = jest.fn<Promise<unknown>, [string, unknown, number]>(async () => true);
    const store = new Map<string, unknown>();
    const provider = withCache({
      get: async (key) => store.get(key),
      set: async (key, value, ttl) => {
        store.set(key, value);
        return set(key, value, ttl);
      },
    });
    await provider.inspectChannel(input);
    await provider.verifyApplication({ applicationId, botToken: 'other-private-bot-token' });
    expect(calls('/applications/@me')).toBe(2);
    const written = JSON.stringify(set.mock.calls);
    for (const secret of [botToken, 'other-private-bot-token', 'Bot ', 'Authorization'])
      expect(written).not.toContain(secret);
    expect(written).not.toContain('username');
    expect(set.mock.calls.every(([, , ttl]) => ttl === 45_000)).toBe(true);
    expect(new Set(set.mock.calls.map(([key]) => key.split(':')[0])).size).toBe(2);
  });

  it('treats cache failures as misses', async () => {
    const provider = withCache({
      get: async () => {
        throw new Error('down');
      },
      set: async () => {
        throw new Error('down');
      },
    });
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
    expect(calls('/applications/@me')).toBe(2);
  });

  it('ignores a cached value that no longer matches the schema', async () => {
    const store = new Map<string, unknown>();
    const provider = withCache({
      get: async (key) => store.get(key),
      set: async (key, value) => store.set(key, value),
    });
    await provider.verifyApplication({ applicationId, botToken });
    for (const key of store.keys()) store.set(key, { id: 'bad' });
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
    expect(calls('/applications/@me')).toBe(2);
  });

  it('remembers a refusal briefly and shares identical lookups in flight', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const provider = withCache(new Keyv());
    overrides.set('/applications/@me', () => json({}, 403));
    const refused = { ok: false, error: { code: 'provider_refused' } };
    const [first, second] = await Promise.all([
      provider.verifyApplication({ applicationId, botToken }),
      provider.verifyApplication({ applicationId, botToken }),
    ]);
    expect([first, second]).toEqual([refused, refused]);
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual(refused);
    expect(calls('/applications/@me')).toBe(1);
    overrides.clear();
    now += 45_001;
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
  });

  it('pauses a rate-limited token until Discord says to retry', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const provider = withCache(new Keyv());
    overrides.set(
      '/applications/@me',
      () => new Response('{}', { status: 429, headers: { 'retry-after': '5' } }),
    );
    const limited = { ok: false, error: { code: 'rate_limited' } };
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual(limited);
    overrides.clear();
    now += 4_000;
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual(limited);
    expect(calls('/applications/@me')).toBe(1);
    now += 1_001;
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
  });

  it('never caches OAuth exchanges, command listings or writes', async () => {
    const set = jest.fn(async () => true);
    const provider = withCache({ get: async () => undefined, set });
    payloads[`/applications/${applicationId}/commands?with_localizations=true`] = [];
    await provider.commands(applicationId, botToken);
    await provider.exchangeGuild(exchange());
    const paths = (set.mock.calls as unknown as Array<[string]>).map(([key]) =>
      key.slice(key.indexOf(':') + 1),
    );
    expect(paths.sort()).toEqual([
      'application:/applications/@me',
      'bot:/users/@me',
      `guild:/guilds/${guildId}`,
    ]);
  });

  it('remembers a refusal in the process when no shared cache is set', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const provider = withCache(new Keyv(), { ...configuration, metadataCacheMs: 0 });
    overrides.set('/applications/@me', () => json({}, 403));
    const refused = { ok: false, error: { code: 'provider_refused' } };
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual(refused);
    expect(await provider.verifyApplication({ applicationId, botToken })).toEqual(refused);
    expect(calls('/applications/@me')).toBe(1);
    overrides.clear();
    now += 10_001;
    expect(await provider.verifyApplication({ applicationId, botToken })).toMatchObject({
      ok: true,
    });
    // A deployment that turns the memory off asks Discord again every time.
    const plain = withCache(new Keyv(), {
      ...configuration,
      metadataCacheMs: 0,
      refusalMemoryMs: 0,
    });
    overrides.set('/applications/@me', () => json({}, 403));
    expect(await plain.verifyApplication({ applicationId, botToken })).toEqual(refused);
    expect(await plain.verifyApplication({ applicationId, botToken })).toEqual(refused);
    expect(calls('/applications/@me')).toBe(4);
  });

  it('is disabled when the lifetime is 0', async () => {
    const cache = { get: jest.fn(async () => undefined), set: jest.fn(async () => true) };
    const provider = withCache(cache, { ...configuration, metadataCacheMs: 0 });
    await provider.verifyApplication({ applicationId, botToken });
    await provider.verifyApplication({ applicationId, botToken });
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
    expect(calls('/applications/@me')).toBe(2);
  });
});

describe('identity proof', () => {
  const userId = '123456789012345690';
  const verifier = 'v'.repeat(43);
  const identity = () => ({
    applicationId,
    clientSecret,
    code: 'one-time-code',
    verifier,
    issuer: 'https://discord.com',
  });
  beforeEach(() => {
    payloads['/oauth2/token'] = {
      access_token: accessToken,
      token_type: 'Bearer',
      scope: 'identify',
      refresh_token: 'private-unused-refresh-token',
      expires_in: 604800,
    };
    payloads['/oauth2/@me'] = {
      application: { id: applicationId },
      scopes: ['identify'],
      user: { id: userId, username: 'member' },
    };
  });

  it('builds an identify-only PKCE authorization URL on the install redirect URI', () => {
    const result = client.identityURL({
      applicationId,
      state: 's'.repeat(43),
      challenge: 'c'.repeat(43),
    });
    if (!result.ok) throw new Error(result.error.code);
    const url = new URL(result.value);
    expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: applicationId,
      response_type: 'code',
      redirect_uri: configuration.redirectUri,
      scope: 'identify',
      state: 's'.repeat(43),
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
    });
    expect(url.searchParams.has('permissions')).toBe(false);
    expect(url.searchParams.has('guild_id')).toBe(false);
    for (const input of [
      { applicationId: 'app', state: 's'.repeat(43), challenge: 'c'.repeat(43) },
      { applicationId, state: 'short', challenge: 'c'.repeat(43) },
      { applicationId, state: 's'.repeat(43), challenge: 'c'.repeat(42) + '=' },
    ])
      expect(client.identityURL(input)).toEqual({ ok: false, error: { code: 'invalid_input' } });
  });

  it('exchanges the code with the PKCE verifier and client secret and returns only the user id', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await client.exchangeIdentity(identity());
      expect(result).toEqual({ ok: true, value: { userId } });
      expect(JSON.stringify(result)).not.toContain(accessToken);
      const [tokenUrl, tokenInit] = fetchProvider.mock.calls[0];
      expect(tokenUrl).toBe('https://discord.com/api/v10/oauth2/token');
      expect(Object.fromEntries(new URLSearchParams(String(tokenInit.body)))).toEqual({
        grant_type: 'authorization_code',
        code: 'one-time-code',
        client_id: applicationId,
        client_secret: clientSecret,
        redirect_uri: configuration.redirectUri,
        code_verifier: verifier,
      });
      expect(fetchProvider.mock.calls[1]).toEqual([
        'https://discord.com/api/v10/oauth2/@me',
        expect.objectContaining({ headers: { Authorization: `Bearer ${accessToken}` } }),
      ]);
      expect(fetchProvider).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
      expect(logged).not.toContain(accessToken);
      expect(logged).not.toContain(clientSecret);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('refuses a wrong issuer, malformed input and an unsafe client secret without calling Discord', async () => {
    for (const input of [
      { ...identity(), issuer: 'https://attacker.example' },
      { ...identity(), issuer: '' },
      { ...identity(), code: '' },
      { ...identity(), code: 'c'.repeat(2049) },
      { ...identity(), verifier: 'short' },
      { ...identity(), applicationId: 'app' },
      { ...identity(), clientSecret: 'has space' },
    ])
      expect((await client.exchangeIdentity(input)).ok).toBe(false);
    expect(await client.exchangeIdentity({ ...identity(), issuer: 'https://evil' })).toEqual({
      ok: false,
      error: { code: 'invalid_grant' },
    });
    expect(fetchProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['a grant without identify', { '/oauth2/token': { scope: 'guilds' } }, 'invalid_grant'],
    [
      'an authorization for another application',
      { '/oauth2/@me': { application: { id: '999999999999999999' } } },
      'invalid_grant',
    ],
    [
      'an authorization without identify',
      { '/oauth2/@me': { scopes: ['guilds'] } },
      'invalid_grant',
    ],
    ['a non-bearer token', { '/oauth2/token': { token_type: 'mac' } }, 'malformed_response'],
    [
      'a token without access_token',
      { '/oauth2/token': { access_token: '' } },
      'malformed_response',
    ],
    ['an identity without user', { '/oauth2/@me': { user: undefined } }, 'malformed_response'],
    ['a malformed user id', { '/oauth2/@me': { user: { id: 'me' } } }, 'malformed_response'],
  ])('rejects %s', async (_name, patch, code) => {
    for (const [path, value] of Object.entries(patch))
      payloads[path] = { ...(payloads[path] as object), ...value };
    const result = await client.exchangeIdentity(identity());
    expect(result).toEqual({ ok: false, error: { code } });
    expect(JSON.stringify(result)).not.toContain(accessToken);
  });

  it('rejects malformed bodies and a refused code without exposing diagnostics', async () => {
    overrides.set('/oauth2/token', () => new Response(`private ${clientSecret}`));
    expect(await client.exchangeIdentity(identity())).toEqual({
      ok: false,
      error: { code: 'malformed_response' },
    });
    overrides.set('/oauth2/token', () =>
      json({ error: 'invalid_grant', error_description: `private ${clientSecret}` }, 400),
    );
    expect(await client.exchangeIdentity(identity())).toEqual({
      ok: false,
      error: { code: 'provider_refused' },
    });
    overrides.delete('/oauth2/token');
    overrides.set('/oauth2/@me', () => json({ detail: accessToken }, 401));
    const refused = await client.exchangeIdentity(identity());
    expect(refused).toEqual({ ok: false, error: { code: 'provider_refused' } });
    expect(JSON.stringify(refused)).not.toContain(accessToken);
  });
});
