import { DEFAULT_CHANNEL_GATEWAY_POLICY } from 'librechat-data-provider';
import type { ChannelLinkView } from 'librechat-data-provider';
import type { ChannelBundle } from './types';
import { IdentityFlow, safeIdentityTicket, safePrivateURL, validActorView } from './identity';
import { ChannelClient } from './client';
import { loadConfig } from './config';
import { SlackClient } from './slack';

const config = loadConfig({
  CHANNEL_SERVICE_TOKEN: 'test-service',
  CHANNEL_TENANT_ID: 'tenant',
  CHANNEL_ID: 'binding',
});
const bundle: ChannelBundle = {
  delivery: { maxDeliveryParts: 100 },
  gateway: { version: 1, ...DEFAULT_CHANNEL_GATEWAY_POLICY },
  channel: {
    channelId: 'binding',
    tenantId: 'tenant',
    agentId: 'agent',
    createdBy: 'owner',
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'r1',
    slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
  },
  agent: { id: 'agent' },
  credentials: { botToken: 'test-bot' },
};
const view = (): ChannelLinkView => ({
  identity: {
    tenantId: 'tenant',
    channelId: 'binding',
    channelRevision: 'r1',
    teamId: 'T1',
    externalUserId: 'U1',
    agentId: 'agent',
  },
  linkId: 'link',
  revision: 'l1',
  state: 'accepted',
  expiresAtMs: Date.now() + 60000,
  accountLabel: 'Personal account',
});
const json = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
function setup() {
  const backend = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const slack = jest
    .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockImplementation(async () => json({ ok: true }));
  return {
    backend,
    slack,
    flow: new IdentityFlow(
      new ChannelClient(config, backend),
      new SlackClient(config, undefined, slack),
    ),
  };
}
function ephemeralCalls(transport: ReturnType<typeof setup>['slack']) {
  return transport.mock.calls.filter(([url]) => String(url).includes('chat.postEphemeral'));
}
function posted(transport: ReturnType<typeof setup>['slack']) {
  const call = ephemeralCalls(transport)[0];
  return new URLSearchParams(String(call?.[1]?.body));
}

describe('private identity linking', () => {
  test('concurrent accepted reads produce one confirmation and one private stale acknowledgement', async () => {
    const { backend, slack, flow } = setup();
    let reads = 0;
    let confirms = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.mockImplementation(async (url) => {
      if (String(url).endsWith('/confirm')) {
        confirms++;
        return json(
          confirms === 1
            ? { ok: true, value: { ...view(), state: 'active' } }
            : { ok: false, error: { code: 'changed' } },
        );
      }
      reads++;
      if (reads === 2) release();
      await bothRead;
      return json({ ok: true, value: view() });
    });
    const reference = JSON.stringify({ linkId: 'link', revision: 'l1' });
    await Promise.all([
      flow.confirm('C1', 'U1', reference, bundle),
      flow.confirm('C1', 'U1', reference, bundle),
    ]);
    const texts = slack.mock.calls.map(
      ([, init]) => new URLSearchParams(String(init?.body)).get('text')!,
    );
    expect(texts.filter((text) => text.includes('Account connected'))).toHaveLength(1);
    expect(texts.filter((text) => text.includes('stale'))).toHaveLength(1);
    expect(backend.mock.calls.every(([url]) => String(url).includes('/identity/U1'))).toBe(true);
    expect(
      slack.mock.calls.every(
        ([url, init]) =>
          String(url).includes('chat.postEphemeral') &&
          new URLSearchParams(String(init?.body)).get('user') === 'U1',
      ),
    ).toBe(true);
  });

  test.each([
    'invalid_ticket',
    'expired',
    'changed',
    'forbidden',
    'already_linked',
    'confirmation_required',
    'revoked',
    'unavailable',
  ])(
    'preserves domain failure %s across lookup, ticket and confirmation without claiming success',
    async (code) => {
      for (const phase of ['lookup', 'ticket', 'confirm']) {
        const { backend, slack, flow } = setup();
        if (phase !== 'lookup')
          backend.mockResolvedValueOnce(
            json({ ok: true, value: phase === 'ticket' ? null : view() }),
          );
        backend.mockResolvedValueOnce(json({ ok: false, error: { code } }));
        if (phase === 'confirm')
          await flow.confirm(
            'C1',
            'U1',
            JSON.stringify({ linkId: 'link', revision: 'l1' }),
            bundle,
          );
        else await flow.prompt('C1', 'U1', bundle);
        expect(posted(slack).get('text')).toContain('stale or unavailable');
        expect(posted(slack).get('text')).not.toContain('Account connected');
        expect(ephemeralCalls(slack)).toHaveLength(1);
      }
    },
  );

  test.each([400, 403, 404, 409, 410])(
    'expected HTTP %i is private unavailability, not a failed interaction',
    async (status) => {
      const { backend, slack, flow } = setup();
      backend.mockResolvedValueOnce(new Response('{}', { status }));
      await flow.prompt('C1', 'U1', bundle);
      expect(posted(slack).get('text')).toContain('stale or unavailable');
    },
  );

  test('a confirmation HTTP conflict is acknowledged, while service outages still propagate', async () => {
    const { backend, slack, flow } = setup();
    backend
      .mockResolvedValueOnce(json({ ok: true, value: view() }))
      .mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await flow.confirm('C1', 'U1', JSON.stringify({ linkId: 'link', revision: 'l1' }), bundle);
    expect(posted(slack).get('text')).toContain('stale or unavailable');
    backend.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(flow.prompt('C1', 'U1', bundle)).rejects.toThrow();
    expect(slack).toHaveBeenCalledTimes(1);
  });

  test('accepted account requires explicit actor-private Slack confirmation', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(json({ ok: true, value: view() }));
    await flow.prompt('C1', 'U1', bundle);
    const payload = posted(slack);
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    expect(payload.get('user')).toBe('U1');
    expect(payload.get('blocks')).toContain('channel_link_confirm');
    expect(payload.get('blocks')).not.toContain('test-service');
    expect(backend).toHaveBeenCalledTimes(1);
  });

  test('a browser ticket is private and the original command is not replayed', async () => {
    const { backend, slack, flow } = setup();
    const ticket = {
      url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
      expiresAtMs: Date.now() + 60000,
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: null }))
      .mockResolvedValueOnce(json({ ok: true, value: ticket }));
    await flow.prompt('C1', 'U1', bundle);
    expect(posted(slack).get('text')).toContain('Connect your LibreChat account');
    expect(backend.mock.calls.map(([url]) => String(url))).toEqual([
      `${config.LIBRECHAT_INTERNAL_URL}/api/channels/service/binding/identity/U1`,
      `${config.LIBRECHAT_INTERNAL_URL}/api/channels/service/binding/identity/U1/ticket`,
    ]);
  });

  test.each([
    'externalUserId',
    'channelRevision',
    'teamId',
    'agentId',
    'tenantId',
    'channelId',
  ] as const)('rejects mismatched %s', async (field) => {
    const { backend, slack, flow } = setup();
    const other = view();
    other.identity[field] = 'other';
    backend.mockResolvedValueOnce(json({ ok: true, value: other }));
    await expect(flow.prompt('C1', 'U1', bundle)).rejects.toThrow();
    expect(slack).not.toHaveBeenCalled();
  });

  test.each(['email@example.com', 'label\nunsafe', 'label\u202eunsafe', ''])(
    'does not disclose unsafe account label %p',
    async (label) => {
      const { backend, slack, flow } = setup();
      const linked = view();
      linked.accountLabel = label;
      backend.mockResolvedValueOnce(json({ ok: true, value: linked }));
      await expect(flow.prompt('C1', 'U1', bundle)).rejects.toThrow();
      expect(slack).not.toHaveBeenCalled();
    },
  );

  test('stale link confirmation does not mutate identity', async () => {
    const { backend, slack, flow } = setup();
    backend.mockResolvedValueOnce(json({ ok: true, value: view() }));
    await flow.confirm('C1', 'U1', JSON.stringify({ linkId: 'link', revision: 'old' }), bundle);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(posted(slack).get('text')).toContain('stale');
  });

  test('confirmation is verified active and never admits the earlier command', async () => {
    const { backend, slack, flow } = setup();
    backend
      .mockResolvedValueOnce(json({ ok: true, value: view() }))
      .mockResolvedValueOnce(json({ ok: true, value: { ...view(), state: 'active' } }));
    await flow.confirm('C1', 'U1', JSON.stringify({ linkId: 'link', revision: 'l1' }), bundle);
    expect(String(backend.mock.calls[1][0])).toContain('/identity/U1/confirm');
    expect(posted(slack).get('text')).toContain('Mention the bot again');
    expect(backend).toHaveBeenCalledTimes(2);
  });

  test('unconfirmed mutation does not claim success', async () => {
    const { backend, slack, flow } = setup();
    backend.mockImplementation(async () => json({ ok: true, value: view() }));
    await expect(
      flow.confirm('C1', 'U1', JSON.stringify({ linkId: 'link', revision: 'l1' }), bundle),
    ).rejects.toThrow('not committed');
    expect(slack).not.toHaveBeenCalled();
  });

  test('expired identity cannot be confirmed', () => {
    const expired = view();
    expired.expiresAtMs = Date.now() - 1;
    expect(validActorView(expired, 'tenant', 'U1', bundle)).toBe(false);
  });
  test.each([
    'https://example.com/x#token',
    'https://user:pass@example.com/x',
    'javascript:alert(1)',
    'http://example.com/x',
    'https://example.com/x|bad',
  ])('rejects unsafe private URL %s', (url) => expect(safePrivateURL(url)).toBe(false));
  test('allows loopback browser fixture without permitting arbitrary HTTP', () =>
    expect(safePrivateURL('http://127.0.0.1:3088/channels/link')).toBe(true));
  test('rejects ticket query and expiry', () => {
    expect(
      safeIdentityTicket({
        url: `https://chat.example/channels/link?ticket=leak#${'a'.repeat(43)}`,
        expiresAtMs: Date.now() + 1000,
      }),
    ).toBe(false);
    expect(
      safeIdentityTicket({
        url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
        expiresAtMs: Date.now() - 1,
      }),
    ).toBe(false);
  });
});

test('an unavailable prior identity issues a fresh private ticket without replaying the original request', async () => {
  const { backend, slack, flow } = setup();
  backend
    .mockResolvedValueOnce(json({ ok: true, value: { ...view(), state: 'unavailable' } }))
    .mockResolvedValueOnce(
      json({
        ok: true,
        value: {
          url: `https://chat.example/channels/link#${'b'.repeat(43)}`,
          expiresAtMs: Date.now() + 60000,
        },
      }),
    );
  await flow.prompt('C1', 'U1', bundle);
  expect(backend.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'U1',
    'ticket',
  ]);
  expect(posted(slack).get('text')).toContain('Connect your LibreChat account');
  expect(posted(slack).get('user')).toBe('U1');
});

test('a signed link-button callback attaches only an opaque attempt to its clicking actor', async () => {
  const { backend, slack, flow } = setup();
  backend.mockResolvedValue(json({ ok: true, value: null }));
  const reference = { linkId: 'link', attempt: 'a'.repeat(64) };
  await flow.open('U1', JSON.stringify(reference), 'https://hooks.slack.com/actions/T1/B1/secret');
  expect(backend.mock.calls[0][0]).toContain('/identity/U1/reply');
  expect(JSON.parse(String(backend.mock.calls[0][1]?.body))).toEqual({
    ...reference,
    responseUrl: 'https://hooks.slack.com/actions/T1/B1/secret',
  });
  expect(slack).not.toHaveBeenCalled();
});

test('confirmation replaces the clicked private card and removes its buttons', async () => {
  const { backend, slack, flow } = setup();
  backend
    .mockResolvedValueOnce(json({ ok: true, value: view() }))
    .mockResolvedValueOnce(json({ ok: true, value: { ...view(), state: 'active' } }));
  await flow.confirm(
    'C1',
    'U1',
    JSON.stringify({ linkId: 'link', revision: 'l1' }),
    bundle,
    undefined,
    'https://hooks.slack.com/actions/T1/B1/secret',
  );
  expect(slack.mock.calls[0][0]).toBe('https://hooks.slack.com/actions/T1/B1/secret');
  const body = JSON.parse(String(slack.mock.calls[0][1]?.body));
  expect(body.replace_original).toBe(true);
  expect(body.blocks).toHaveLength(1);
  expect(body.text).toContain('Account connected');
});

test('failed Slack replacement retains confirmed consent and sends a private success fallback', async () => {
  const { backend, slack, flow } = setup();
  backend
    .mockResolvedValueOnce(json({ ok: true, value: view() }))
    .mockResolvedValueOnce(json({ ok: true, value: { ...view(), state: 'active' } }));
  slack.mockRejectedValueOnce(new Error('remote unavailable'));
  await flow.confirm(
    'C1',
    'U1',
    JSON.stringify({ linkId: 'link', revision: 'l1' }),
    bundle,
    undefined,
    'https://hooks.slack.com/actions/T1/B1/secret',
  );
  expect(String(slack.mock.calls[1][0])).toContain('chat.postEphemeral');
  expect(new URLSearchParams(String(slack.mock.calls[1][1]?.body)).get('user')).toBe('U1');
});

test('repeated confirmation recognizes the active link without mutating it again', async () => {
  const { backend, slack, flow } = setup();
  backend.mockResolvedValueOnce(
    json({ ok: true, value: { ...view(), state: 'active', revision: 'confirmed' } }),
  );
  await flow.confirm(
    'C1',
    'U1',
    JSON.stringify({ linkId: 'link', revision: 'l1' }),
    bundle,
    undefined,
    'https://hooks.slack.com/actions/T1/B1/secret',
  );
  expect(backend).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(slack.mock.calls[0][1]?.body)).text).toContain('Account connected');
});

describe('workspace-scoped linking, handles, and prompt auto-replay', () => {
  test('validActorView accepts workspace-scoped views across workspace channels and rejects mismatches', () => {
    const workspaceView: ChannelLinkView = {
      ...view(),
      scope: 'workspace',
      identity: {
        ...view().identity,
        appId: 'A1',
        channelId: 'workspace:A1:T1',
        channelRevision: 'other-rev',
        agentId: 'other-agent',
      },
    };
    expect(validActorView(workspaceView, 'tenant', 'U1', bundle)).toBe(true);
    expect(
      validActorView(
        {
          ...workspaceView,
          identity: { ...workspaceView.identity, appId: 'A2', channelId: 'workspace:A2:T1' },
        },
        'tenant',
        'U1',
        bundle,
      ),
    ).toBe(false);
    expect(
      validActorView(
        { ...workspaceView, identity: { ...workspaceView.identity, channelId: 'workspace:A1:T2' } },
        'tenant',
        'U1',
        bundle,
      ),
    ).toBe(false);
    expect(
      validActorView(
        { ...workspaceView, identity: { ...workspaceView.identity, teamId: 'T2' } },
        'tenant',
        'U1',
        bundle,
      ),
    ).toBe(false);
  });

  test('prompt resolves handle via users.info, degrades to fallback on missing_scope, and forwards pendingPrompt to /ticket', async () => {
    const { backend, slack, flow } = setup();
    slack.mockImplementation(async (url) => {
      if (String(url).includes('users.info')) return json({ ok: false, error: 'missing_scope' });
      return json({ ok: true });
    });
    const ticket = {
      linkId: 'link',
      attempt: 'a'.repeat(64),
      url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
      expiresAtMs: Date.now() + 60000,
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: null }))
      .mockResolvedValueOnce(json({ ok: true, value: ticket }));

    const pendingPrompt = {
      eventId: 'evt-1',
      externalChannelId: 'C12345',
      externalThreadKey: '1700000000.1',
      externalMessageKey: '1700000000.1',
      actor: { externalUserId: 'U1', teamId: 'T1', appId: 'A1' },
      input: 'Summarize this thread',
    };
    await flow.prompt('C12345', 'U1', bundle, undefined, {
      pendingPrompt,
      fallbackHandle: '@alice.fallback',
    });

    const ticketBody = JSON.parse(String(backend.mock.calls[1][1]?.body));
    expect(ticketBody).toEqual({
      actorHandle: 'alice.fallback',
      originExternalChannelId: 'C12345',
      pendingPrompt,
    });
    expect(posted(slack).get('text')).toContain(
      'Your message will run automatically once you confirm.',
    );
  });

  test('prompt resolves handle via shared SlackClient.getUserInfo with displayName fallback', async () => {
    const { backend, slack, flow } = setup();
    slack.mockImplementation(async (url, init) => {
      if (String(url).includes('users.info')) {
        const userId = new URLSearchParams(String(init?.body ?? '')).get('user');
        if (userId === 'U1') {
          return json({
            ok: true,
            user: {
              id: 'U1',
              name: 'alice.smith',
              profile: { display_name_normalized: 'Alice Smith' },
            },
          });
        }
        return json({
          ok: true,
          user: {
            id: 'U2',
            name: '',
            profile: { display_name_normalized: 'Bob Jones' },
          },
        });
      }
      return json({ ok: true });
    });
    const ticket = {
      linkId: 'link',
      attempt: 'a'.repeat(64),
      url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
      expiresAtMs: Date.now() + 60000,
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: null }))
      .mockResolvedValueOnce(json({ ok: true, value: ticket }))
      .mockResolvedValueOnce(json({ ok: true, value: null }))
      .mockResolvedValueOnce(json({ ok: true, value: ticket }));

    await flow.prompt('C12345', 'U1', bundle, undefined, { fallbackHandle: 'ignored' });
    await flow.prompt('C12345', 'U2', bundle, undefined, { fallbackHandle: 'ignored' });

    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toMatchObject({
      actorHandle: 'alice.smith',
    });
    expect(JSON.parse(String(backend.mock.calls[3][1]?.body))).toMatchObject({
      actorHandle: 'Bob Jones',
    });
  });

  test('validActorView accepts cross-channel active legacy links but keeps accepted legacy links channel-local', () => {
    const otherChannelIdentity = {
      ...view().identity,
      channelId: 'other-channel',
      agentId: 'other-agent',
      channelRevision: 'other-rev',
    };
    expect(
      validActorView(
        { ...view(), state: 'active', identity: otherChannelIdentity },
        'tenant',
        'U1',
        bundle,
      ),
    ).toBe(true);
    expect(
      validActorView(
        { ...view(), state: 'accepted', identity: otherChannelIdentity },
        'tenant',
        'U1',
        bundle,
      ),
    ).toBe(false);
  });

  test('confirm forwards interaction handle and renders replayed workspace confirmation', async () => {
    const { backend, slack, flow } = setup();
    const workspaceAccepted: ChannelLinkView = {
      ...view(),
      scope: 'workspace',
      actorHandle: 'alice',
      hasPendingPrompt: true,
      identity: { ...view().identity, appId: 'A1', channelId: 'workspace:A1:T1' },
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: workspaceAccepted }))
      .mockResolvedValueOnce(
        json({ ok: true, value: { ...workspaceAccepted, state: 'active', replayed: true } }),
      );
    await flow.confirm(
      'C12345',
      'U1',
      JSON.stringify({ linkId: 'link', revision: 'l1' }),
      bundle,
      undefined,
      'https://hooks.slack.com/actions/T1/B1/secret',
      'alice',
    );
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toEqual({
      linkId: 'link',
      revision: 'l1',
      actorHandle: 'alice',
    });
    const replaced = JSON.parse(String(slack.mock.calls[0][1]?.body));
    expect(replaced.text).toContain('Connected @alice');
    expect(replaced.text).toContain('Running your request now');
  });

  test('preserves the Slack file-attachment warning when queuing and replaying a prompt with files', async () => {
    const { backend, slack, flow } = setup();
    const ticket = {
      linkId: 'link',
      attempt: 'a'.repeat(64),
      url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
      expiresAtMs: Date.now() + 60000,
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: null }))
      .mockResolvedValueOnce(json({ ok: true, value: ticket }));

    await flow.prompt('C12345', 'U1', bundle, undefined, {
      pendingPrompt: {
        eventId: 'evt-files',
        externalChannelId: 'C12345',
        externalThreadKey: '1700000000.1',
        externalMessageKey: '1700000000.1',
        actor: { externalUserId: 'U1', teamId: 'T1', appId: 'A1' },
        input: 'Summarize this PDF',
      },
      attachments: true,
    });
    expect(posted(slack).get('text')).toContain('attached Slack files are not read');

    const workspaceAccepted: ChannelLinkView = {
      ...view(),
      scope: 'workspace',
      actorHandle: 'alice',
      hasPendingPrompt: true,
      identity: { ...view().identity, appId: 'A1', channelId: 'workspace:A1:T1' },
    };
    backend
      .mockResolvedValueOnce(json({ ok: true, value: workspaceAccepted }))
      .mockResolvedValueOnce(
        json({
          ok: true,
          value: {
            ...workspaceAccepted,
            state: 'active',
            replayed: true,
            replayedAttachments: true,
          },
        }),
      );
    await flow.confirm(
      'C12345',
      'U1',
      JSON.stringify({ linkId: 'link', revision: 'l1' }),
      bundle,
      undefined,
      'https://hooks.slack.com/actions/T1/B1/secret',
      'alice',
    );
    const confirmBody = JSON.parse(String(slack.mock.calls.at(-1)?.[1]?.body));
    expect(confirmBody.text).toContain('attached Slack files are not read');
  });
});
