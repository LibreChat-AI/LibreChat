import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import {
  channelConfigSchema,
  channelGatewayWirePolicySchema,
  sharedSlackGatewayPolicySchema,
} from 'librechat-data-provider';
import type { SharedSlackGatewayBootstrap, ChannelServiceBundle } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import { SlackClient, SlackWriteError } from '../slack';
import { WorkspaceClient } from './client';
import { slackRouteLookup } from './route';
import { loadBootstrap } from '../config';
import { SharedGatewayApp } from './app';
import { slack } from '../providers';

const settings: SharedSlackGatewayBootstrap = {
  gateway: channelGatewayWirePolicySchema.parse({
    ...channelConfigSchema.parse({ transport: 'webhook' }),
    version: 1,
  }),
  messageAdapter: false,
  workers: sharedSlackGatewayPolicySchema.parse({ ingressConcurrency: 1 }),
};
const envelope = (team = 'T1') => ({
  type: 'event_callback',
  event_id: `event-${team}`,
  team_id: team,
  api_app_id: 'A1',
  event: {
    type: 'app_mention',
    user: 'UACTOR',
    channel: 'C1',
    ts: '1.000001',
    text: '<@UBOT> hello',
  },
});
const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function fixture(messageAdapter?: boolean) {
  const bootstrap = loadBootstrap({
    CHANNEL_SERVICE_TOKEN: 'test-service-token-32-characters-minimum',
  });
  if (bootstrap.mode !== 'shared') throw new Error('Expected shared config');
  const calls: Array<{
    path: string;
    search: string;
    tenant: string | null;
    body: Record<string, unknown>;
  }> = [];
  let unmapped: 'unmapped' | 'retired_thread' | undefined;
  let routingGate: Promise<void> | undefined;
  /** Absent stands for a server from before the signer route. */
  let signer: object | 'stalls' | undefined;
  let admission = { status: 200, body: { runId: 'durable-run', duplicate: false } as object };
  const normalize = jest.fn(slack.channels.normalize);
  const transport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
    async (input, init) => {
      const { pathname: path, search } = new URL(String(input));
      const body = JSON.parse(String(init?.body ?? '{}'));
      const tenant = new Headers(init?.headers).get('X-Tenant-Id');
      calls.push({ path, search, tenant, body });
      if (path.endsWith('/service/workspaces')) return json({ ...settings, messageAdapter });
      if (path.endsWith('/signer')) {
        if (signer !== 'stalls') return signer ? json(signer) : json({}, 404);
        return new Promise<never>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      if (path.endsWith('/app') && body.appId === 'AGONE') return json({}, 404);
      if (path.endsWith('/app'))
        return json({
          tenantId: body.tenantId,
          appId: body.appId,
          signingSecret: body.appId === 'A1' ? 'test-signature' : 'second-signature',
        });
      if (path.endsWith('/resolve')) {
        await routingGate;
        const suffix = body.teamId === 'T1' ? 'a' : 'b';
        if (unmapped)
          return json({
            kind: unmapped,
            workspace: {
              tenantId: 'org.a',
              workspaceId: 'workspace-a',
              appId: 'A1',
              teamId: 'T1',
              teamName: 'Sandbox',
              botUserId: 'UBOT',
              status: 'active',
              revision: 'r1',
              scopes: [],
            },
            botToken: 'xoxb-test-token',
          });
        return json({
          kind: 'bound',
          tenantId: `org.${suffix}`,
          workspaceId: `workspace-${suffix}`,
          channelId: `binding-${suffix}`,
        });
      }
      if (path.endsWith('/lifecycle')) return new Response(null, { status: 204 });
      if (path.includes('/service/slack/')) {
        const suffix = path.endsWith('binding-a') ? 'a' : 'b';
        return json({
          channel: {
            channelId: `binding-${suffix}`,
            tenantId: `org.${suffix}`,
            workspaceId: `workspace-${suffix}`,
            agentId: 'agent',
            createdBy: 'owner',
            type: 'slack',
            status: 'active',
            credentialMode: 'per_user',
            revision: 'r1',
            slack: { teamId: suffix === 'a' ? 'T1' : 'T2', appId: 'A1', botUserId: 'UBOT' },
          },
          credentials: { botToken: 'xoxb-test-token', signingSecret: 'test-signature' },
          agent: { id: 'agent' },
          delivery: { maxDeliveryParts: 100 },
          gateway: settings.gateway,
        } satisfies ChannelServiceBundle);
      }
      if (path.endsWith('/runs')) return json(admission.body, admission.status);
      if (path.endsWith('/identity/UACTOR')) return json({ ok: true, value: null });
      if (path.endsWith('/identity/UACTOR/ticket'))
        return json({
          ok: true,
          value: {
            linkId: 'link-a',
            attempt: 'b'.repeat(64),
            url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
            expiresAtMs: Date.now() + 60_000,
          },
        });
      if (path.endsWith('/stop-thread')) return json({ cancellationRequested: false });
      if (path.endsWith('/assistant/thread')) return json({ authorized: true });
      if (path.endsWith('/review')) return new Response('{}', { status: 409 });
      throw new Error(`Unexpected fixture path ${path}`);
    },
  );
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const client = new WorkspaceClient(bootstrap.config, transport);
  const app = new SharedGatewayApp(
    bootstrap.config,
    client,
    settings,
    log,
    { normalize },
    transport,
  );
  app.ready = true;
  return {
    app,
    calls,
    transport,
    log,
    normalize,
    setAdmission: (status: number, body: object) => {
      admission = { status, body };
    },
    setUnmapped: (kind: 'unmapped' | 'retired_thread' = 'unmapped') => {
      unmapped = kind;
    },
    setGate: (gate: Promise<void>) => {
      routingGate = gate;
    },
    setSigner: (answer: object | 'stalls') => {
      signer = answer;
    },
  };
}

describe.each([undefined, false, true])(
  'shared signed Slack HTTP ingress (adapter: %s)',
  (enabled) => {
    parity(enabled);
  },
);

function parity(enabled: boolean | undefined) {
  let current: ReturnType<typeof fixture>;
  let server: ReturnType<typeof createServer>;
  let base: string;
  beforeEach(async () => {
    current = fixture(enabled);
    server = createServer((req, res) => void current.app.http(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    jest.restoreAllMocks();
  });
  function send(body: object, valid = true, tenantId = 'org.a', appId = 'A1') {
    const bytes = JSON.stringify(body),
      timestamp = String(Math.floor(Date.now() / 1000));
    const secret = appId === 'A1' ? 'test-signature' : 'second-signature';
    const signature =
      'v0=' +
      createHmac('sha256', valid ? secret : 'wrong')
        .update(`v0:${timestamp}:${bytes}`)
        .digest('hex');
    return fetch(base + `/slack/events/${tenantId}/${appId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Slack-Signature': signature,
        'X-Slack-Request-Timestamp': timestamp,
      },
      body: bytes,
    });
  }
  it('verifies original bytes before workspace routing or URL verification', async () => {
    expect((await send(envelope(), false)).status).toBe(401);
    expect(current.calls.some(({ path }) => path.endsWith('/resolve'))).toBe(false);
    const challenge = await send({ type: 'url_verification', challenge: 'test-challenge' });
    expect(await challenge.json()).toEqual({ challenge: 'test-challenge' });
    expect(current.calls.filter(({ path }) => path.endsWith('/resolve'))).toHaveLength(0);
    expect(current.normalize).not.toHaveBeenCalled();
  });
  it('uses each resolved tenant/binding for durable admission without forwarding a caller tenant', async () => {
    expect((await send(envelope())).status).toBe(200);
    expect((await send(envelope('T2'), true, 'org.b')).status).toBe(200);
    const admissions = current.calls.filter(({ path }) => path.endsWith('/runs'));
    expect(admissions.map(({ path, tenant }) => ({ path, tenant }))).toEqual([
      { path: '/api/channels/service/binding-a/runs', tenant: 'org.a' },
      { path: '/api/channels/service/binding-b/runs', tenant: 'org.b' },
    ]);
    expect(
      current.calls
        .filter(({ path }) => path.includes('/service/workspaces'))
        .every(({ tenant }) => tenant === null),
    ).toBe(true);
  });
  it.each([
    { event: envelope().event, channel: 'C1', thread: '1.000001', input: 'hello' },
    {
      event: {
        ...envelope().event,
        ts: '2.000002',
        thread_ts: '1.000001',
        text: '<@UBOT> reply',
      },
      channel: 'C1',
      thread: '1.000001',
      input: 'reply',
    },
    {
      event: {
        ...envelope().event,
        type: 'message',
        channel: 'D1',
        channel_type: 'im',
        text: '  hi <@UBOT>  ',
      },
      channel: 'D1',
      thread: '1.000001',
      input: 'hi',
    },
  ])(
    'preserves admission and lookup identities for $input without extra HTTP calls',
    async ({ event, channel, thread, input }) => {
      expect((await send({ ...envelope(), event })).status).toBe(200);
      expect(current.calls.map(({ path }) => path)).toEqual([
        '/api/channels/service/workspaces',
        '/api/channels/service/workspaces/app',
        '/api/channels/service/workspaces/resolve',
        '/api/channels/service/slack/org.a/binding-a',
        '/api/channels/service/binding-a/runs',
      ]);
      const expected = {
        eventId: 'event-T1',
        externalChannelId: channel,
        externalThreadKey: `${channel}:${thread}`,
        externalMessageKey: `${channel}:${event.ts}`,
        actor: { teamId: 'T1', appId: 'A1', externalUserId: 'UACTOR' },
        input,
      };
      expect(current.calls[2].body).toEqual({
        appId: 'A1',
        teamId: 'T1',
        tenantId: 'org.a',
        target: {
          kind: 'thread',
          actorId: 'UACTOR',
          externalChannelId: channel,
          externalThreadKey: expected.externalThreadKey,
        },
      });
      expect(current.calls[4]).toMatchObject({ tenant: 'org.a', body: expected });
      if (enabled) {
        expect(current.normalize).toHaveBeenCalledTimes(1);
        expect(current.normalize.mock.results[0].value).toEqual({
          kind: 'message',
          admission: expected,
        });
      } else {
        expect(current.normalize).not.toHaveBeenCalled();
      }
    },
  );
  it.each([
    { status: 200, body: { runId: 'durable-run', duplicate: true }, expected: 200 },
    { status: 200, body: { duplicate: false }, expected: 503 },
    { status: 403, body: { error: 'forbidden' }, expected: 503 },
    { status: 503, body: { error: 'unavailable' }, expected: 503 },
  ])(
    'preserves acknowledgement ($status -> $expected) without another admission',
    async ({ status, body, expected }) => {
      current.setAdmission(status, body);
      expect((await send(envelope())).status).toBe(expected);
      expect(current.calls.filter(({ path }) => path.endsWith('/runs'))).toHaveLength(1);
    },
  );
  it('keeps explicit link_required on the existing private reply path', async () => {
    current.setAdmission(403, { error: 'channel_link_required' });
    const reply = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send(envelope())).status).toBe(200);
    expect(current.calls.slice(4).map(({ path, tenant }) => [path, tenant])).toEqual([
      ['/api/channels/service/binding-a/runs', 'org.a'],
      ['/api/channels/service/binding-a/identity/UACTOR', 'org.a'],
      ['/api/channels/service/binding-a/identity/UACTOR/ticket', 'org.a'],
    ]);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(
      'xoxb-test-token',
      expect.objectContaining({ channel: 'C1', user: 'UACTOR' }),
      expect.any(AbortSignal),
    );
    reply.mockRejectedValueOnce(new SlackWriteError('unknown'));
    expect((await send({ ...envelope(), event_id: 'event-next' })).status).toBe(503);
  });
  it('leaves native Stop outside the adapter', async () => {
    const event = {
      ...envelope().event,
      type: 'agent_session_stopped',
      thread_ts: '1.000001',
      event_ts: '1.000002',
    };
    const organization = {
      team_id: 'E1',
      authorizations: [{ enterprise_id: 'E1', team_id: 'T1' }],
    };
    for (const origin of [{}, organization]) {
      current.calls.length = 0;
      expect((await send({ ...envelope(), ...origin, event })).status).toBe(200);
      expect(current.calls.at(-1)?.path).toBe('/api/channels/service/binding-a/runs/stop-thread');
    }
    expect(current.normalize).not.toHaveBeenCalled();
  });
  it('routes assistant_thread_started and assistant_thread_context_changed outside the message adapter', async () => {
    const started = {
      ...envelope(),
      event: {
        type: 'assistant_thread_started',
        event_ts: '1.000003',
        assistant_thread: {
          user_id: 'UACTOR',
          channel_id: 'D1',
          thread_ts: '1.000003',
          context: { channel_id: 'C1', team_id: 'T1' },
        },
      },
    };
    const changed = {
      ...started,
      event: {
        ...started.event,
        type: 'assistant_thread_context_changed',
        event_ts: '1.000004',
      },
    };
    for (const payload of [started, changed]) {
      current.calls.length = 0;
      expect((await send(payload)).status).toBe(200);
      expect(current.calls.at(-1)?.path).toBe('/api/channels/service/binding-a/assistant/thread');
    }
    expect(current.normalize).not.toHaveBeenCalled();
  });
  it('routes inline one-click tool approval buttons by runId', async () => {
    const expiresAt = Date.now() + 60_000;
    const interaction = {
      type: 'block_actions',
      team: { id: 'T1' },
      api_app_id: 'A1',
      user: { id: 'UACTOR' },
      channel: { id: 'C1' },
      actions: [
        {
          action_id: 'channel_native_approve_once',
          value: JSON.stringify({
            runId: 'run-1',
            revision: 'r1',
            actionId: 'act-1',
            channelId: 'C1',
            actorId: 'UACTOR',
            expiresAt,
            decision: 'approve',
            scope: 'once',
          }),
        },
      ],
    };
    const bytes = new URLSearchParams({ payload: JSON.stringify(interaction) }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature =
      'v0=' +
      createHmac('sha256', 'test-signature').update(`v0:${timestamp}:${bytes}`).digest('hex');
    const reply = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    current.calls.length = 0;
    const response = await fetch(base + '/slack/interactions/org.a/A1', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Slack-Signature': signature,
        'X-Slack-Request-Timestamp': timestamp,
      },
      body: bytes,
    });
    expect(response.status).toBe(200);
    expect(current.calls.some(({ path }) => path.endsWith('/resolve'))).toBe(true);
    expect(current.calls.some(({ path }) => path.endsWith('/runs/run-1/review'))).toBe(true);
    reply.mockRestore();
  });
  it.each([
    { user: 'UBOT' },
    { bot_id: 'B1' },
    { subtype: 'message_changed' },
    { type: 'message', channel_type: 'channel' },
  ])('does not admit ignored activity: %p', async (overrides) => {
    expect(
      (await send({ ...envelope(), event: { ...envelope().event, ...overrides } })).status,
    ).toBe(200);
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
  });
  it.each([
    ['a thread reply without a mention, by the person who mentioned', { thread_ts: '1.000001' }],
    [
      'a thread reply without a mention, by another person',
      { user: 'UOTHER', thread_ts: '1.000001' },
    ],
    ["another bot's message without a mention", { bot_id: 'B2', user: 'UBOT2' }],
    ['a private channel message', { channel_type: 'group', channel: 'G1' }],
    ['a group direct message', { channel_type: 'mpim', channel: 'G2' }],
  ])('starts no run for %s', async (_name, overrides) => {
    expect((await send(envelope())).status).toBe(200);
    const event = {
      ...envelope().event,
      type: 'message',
      channel_type: 'channel',
      ts: '2.000002',
      text: 'and another question',
      ...overrides,
    };
    expect((await send({ ...envelope(), event_id: 'event-2', event })).status).toBe(200);
    expect(current.calls.filter(({ path }) => path.endsWith('/runs'))).toHaveLength(1);
  });
  it('asks for a run again when Slack sends the mention of an edited message', async () => {
    expect((await send(envelope())).status).toBe(200);
    const event = {
      ...envelope().event,
      text: '<@UBOT> hello again',
      edited: { user: 'UACTOR', ts: '1.000009' },
    };
    expect((await send({ ...envelope(), event_id: 'event-edit', event })).status).toBe(200);
    const admissions = current.calls.filter(({ path }) => path.endsWith('/runs'));
    expect(admissions.map(({ body }) => [body.eventId, body.externalMessageKey])).toEqual([
      ['event-T1', 'C1:1.000001'],
      ['event-edit', 'C1:1.000001'],
    ]);
  });
  it('admits the text of a message sent with a file', async () => {
    const event = {
      ...envelope().event,
      type: 'message',
      channel_type: 'im',
      subtype: 'file_share',
      files: [{ id: 'F1' }],
    };
    expect((await send({ ...envelope(), event })).status).toBe(200);
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(true);
  });
  it('isolates callback tenants and validates each app with its own secret', async () => {
    const wrongTenant = await send(envelope(), true, 'org.b');
    expect(wrongTenant.status).toBe(503);
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
    const challenge = await send(
      { type: 'url_verification', challenge: 'second-app' },
      true,
      'org.b',
      'A2',
    );
    expect(await challenge.json()).toEqual({ challenge: 'second-app' });
    expect((await send(envelope(), true, 'org.a', 'A2')).status).toBe(503);
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
  });
  it('leaves overload unacknowledged for redelivery rather than queueing another request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    current.setGate(gate);
    const first = send(envelope());
    while (!current.calls.some(({ path }) => path.endsWith('/resolve')))
      await new Promise((resolve) => setImmediate(resolve));
    try {
      expect((await send(envelope('T2'), true, 'org.b')).status).toBe(503);
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
    expect(current.calls.filter(({ path }) => path.endsWith('/resolve'))).toHaveLength(1);
  });
  it('reports an unmapped agent privately without admitting a run', async () => {
    current.setUnmapped();
    const notice = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send(envelope())).status).toBe(200);
    expect(notice).toHaveBeenCalledWith(
      'xoxb-test-token',
      expect.objectContaining({
        channel: 'C1',
        user: 'UACTOR',
        text: expect.stringContaining('No agent'),
      }),
      expect.any(AbortSignal),
    );
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
  });
  it.each(['unmapped', 'retired_thread'] as const)(
    'acknowledges permanently rejected %s notices but retries uncertain or temporary failures',
    async (kind) => {
      current.setUnmapped(kind);
      const notice = jest.spyOn(SlackClient.prototype, 'ephemeral');
      jest
        .spyOn(SlackClient.prototype, 'openConversation')
        .mockRejectedValue(new SlackWriteError('permanent'));
      for (const outcome of ['permanent', 'retryable', 'unknown'] as const) {
        notice.mockRejectedValueOnce(new SlackWriteError(outcome));
        expect((await send({ ...envelope(), event_id: `event-${outcome}` })).status).toBe(
          outcome === 'permanent' ? 200 : 503,
        );
      }
      expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
    },
  );
  const direct = () => ({
    ...envelope(),
    event: {
      ...envelope().event,
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      text: 'hello',
    },
  });
  it('answers a direct message without an agent once, with a message that stays', async () => {
    current.setUnmapped();
    const post = jest.spyOn(SlackClient.prototype, 'postMessage').mockResolvedValue({
      channel: 'D1',
      ts: '2.000002',
    });
    const reply = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send(direct())).status).toBe(200);
    expect((await send(direct())).status).toBe(200);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({
      channel: 'D1',
      thread_ts: '1.000001',
      text: expect.stringContaining('Settings, Integrations, Slack'),
    });
    expect(reply).not.toHaveBeenCalled();
  });
  it('asks a direct message without a link to connect once, and logs no identity', async () => {
    current.setAdmission(403, { error: 'channel_link_required' });
    const post = jest.spyOn(SlackClient.prototype, 'postMessage').mockResolvedValue({
      channel: 'D1',
      ts: '2.000002',
    });
    const reply = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send(direct())).status).toBe(200);
    expect((await send(direct())).status).toBe(200);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({ channel: 'D1', thread_ts: '1.000001' });
    expect(reply).not.toHaveBeenCalled();
    // A second ticket would void the button already sent.
    expect(current.calls.filter(({ path }) => path.endsWith('/ticket'))).toHaveLength(1);
    expect(current.log.info.mock.calls.filter(([event]) => event === 'slack_event')).toStrictEqual([
      ['slack_event', { type: 'message.im', app: 'A1', decision: 'asked_to_link' }],
      ['slack_event', { type: 'message.im', app: 'A1', decision: 'already_answered' }],
    ]);
  });
  it.each([
    ['direct chat', 'refused for good', 200, 1],
    ['direct chat', 'of unknown outcome', 503, 2],
    ['direct chat', 'aborted before sending', 503, 2],
    ['direct chat', 'deferred', 503, 2],
    ['channel', 'refused for good', 200, 1],
    ['channel', 'of unknown outcome', 503, 2],
    ['channel', 'aborted before sending', 503, 2],
    ['channel', 'deferred', 503, 2],
  ])(
    'keeps a notice in a %s that is %s for redelivery unless Slack decided it (%i)',
    async (chat, failure, status, writes) => {
      current.setUnmapped();
      // A refused notice is tried once more in the own chat, which the direct chat already is.
      jest.spyOn(SlackClient.prototype, 'openConversation').mockResolvedValue('D1');
      if (chat === 'channel')
        jest.spyOn(SlackClient.prototype, 'postMessage').mockResolvedValue({
          channel: 'D1',
          ts: '2.000002',
        });
      const method = chat === 'direct chat' ? 'postMessage' : 'ephemeral';
      const real = SlackClient.prototype[method] as (...args: unknown[]) => Promise<never>;
      const write = jest.spyOn(SlackClient.prototype, method) as jest.Mock;
      write.mockResolvedValue({ channel: 'D1', ts: '2.000002' });
      write.mockImplementationOnce(function (this: SlackClient, token: string, message: object) {
        if (failure === 'aborted before sending')
          return real.call(this, token, message, AbortSignal.abort());
        const outcomes = { 'refused for good': 'permanent', deferred: 'retryable' } as const;
        const outcome = outcomes[failure as keyof typeof outcomes] ?? 'unknown';
        return Promise.reject(new SlackWriteError(outcome));
      });
      const delivery = chat === 'direct chat' ? direct() : envelope();
      expect((await send(delivery)).status).toBe(status);
      expect((await send(delivery)).status).toBe(200);
      expect(write).toHaveBeenCalledTimes(writes);
    },
  );
  it.each([
    ['', 'unknown', 503, 2],
    ['', 'retryable', 503, 2],
    ['hello', 'unknown', 200, 1],
  ] as const)(
    'has Slack send a message again when its attachment notice was all it got (%j, %s)',
    async (text, outcome, status, writes) => {
      const post = jest.spyOn(SlackClient.prototype, 'postMessage').mockResolvedValue({
        channel: 'D1',
        ts: '2.000002',
      });
      post.mockRejectedValueOnce(new SlackWriteError(outcome));
      const delivery = direct();
      Object.assign(delivery.event, {
        text,
        subtype: 'file_share',
        files: [{ id: 'F1', mode: 'external' }],
      });
      expect((await send(delivery)).status).toBe(status);
      current.setAdmission(200, { runId: 'durable-run', duplicate: true });
      expect((await send(delivery)).status).toBe(200);
      expect(post).toHaveBeenCalledTimes(writes);
    },
  );
  it('sends a refused private message to the direct chat, never to the channel', async () => {
    current.setAdmission(403, { error: 'channel_link_required' });
    jest
      .spyOn(SlackClient.prototype, 'ephemeral')
      .mockRejectedValue(new SlackWriteError('permanent', 0, '', 'user_not_in_channel'));
    jest.spyOn(SlackClient.prototype, 'openConversation').mockResolvedValue('D9');
    const post = jest.spyOn(SlackClient.prototype, 'postMessage').mockResolvedValue({
      channel: 'D9',
      ts: '2.000002',
    });
    expect((await send(envelope())).status).toBe(200);
    expect(post.mock.calls.map(([, message]) => message.channel)).toEqual(['D9']);
    const blocks = JSON.stringify(post.mock.calls[0][1].blocks);
    expect(blocks).toContain('channel_link_open');
    expect(blocks).toContain('<#C1>');
  });
  it.each([
    ['a bare mention', 'What is wanted', { text: ' <@UBOT> ' }, {}, 'How can I help?'],
    [
      'a refusal that stays',
      'why it was not run',
      {},
      { status: 403, body: { error: 'channel_actor_mismatch' } },
      'could not accept this message',
    ],
  ])('answers %s with %s', async (_case, _answer, event, refusal, text) => {
    if ('status' in refusal) current.setAdmission(refusal.status, refusal.body);
    const reply = jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send({ ...envelope(), event: { ...envelope().event, ...event } })).status).toBe(
      200,
    );
    expect(reply.mock.calls.map(([, message]) => message.text)).toEqual([
      expect.stringContaining(text),
    ]);
  });
  it.each(['file', 'file_comment', 'invalid'])(
    'acknowledges unsupported %s reactions without routing or admission',
    async (type) => {
      for (const eventType of ['reaction_added', 'reaction_removed']) {
        const result = await send({
          ...envelope(),
          event: {
            type: eventType,
            user: 'UACTOR',
            reaction: 'thumbsup',
            event_ts: '1.000001',
            item: { type, id: 'file-a' },
          },
        });
        expect(result.status).toBe(200);
      }
      expect(
        current.calls.some(({ path }) => path.endsWith('/resolve') || path.endsWith('/runs')),
      ).toBe(false);
    },
  );

  it('checks lifecycle notifications with the service instead of disconnecting from event timestamps', async () => {
    expect((await send({ ...envelope(), event: { type: 'app_uninstalled' } })).status).toBe(200);
    expect(current.normalize).not.toHaveBeenCalled();
    expect(current.calls.find(({ path }) => path.endsWith('/lifecycle'))?.body).toEqual({
      tenantId: 'org.a',
      appId: 'A1',
      teamId: 'T1',
    });
    expect(current.calls.some(({ path }) => path.endsWith('/runs'))).toBe(false);
  });
}

it('routes action references by durable run/link/message identity and rejects a different app', () => {
  const payload = {
    type: 'block_actions',
    api_app_id: 'A1',
    team: { id: 'T1' },
    user: { id: 'UACTOR' },
    actions: [
      {
        action_id: 'channel_link_confirm',
        value: JSON.stringify({ linkId: 'link-a', revision: 'r1' }),
      },
    ],
  };
  expect(slackRouteLookup({ kind: 'interaction', payload }, 'A1')?.target).toEqual({
    kind: 'link',
    linkId: 'link-a',
  });
  for (const actionId of ['channel_run_cancel', 'channel_run_retry']) {
    expect(
      slackRouteLookup(
        {
          kind: 'interaction',
          payload: {
            ...payload,
            actions: [
              {
                action_id: actionId,
                value: JSON.stringify({ runId: 'run-a', revision: 'r1' }),
              },
            ],
          },
        },
        'A1',
      )?.target,
    ).toEqual({ kind: 'run', runId: 'run-a' });
  }
  expect(() => slackRouteLookup({ kind: 'interaction', payload }, 'A2')).toThrow(
    'Slack app mismatch',
  );
});

describe('callback addresses that name no app', () => {
  let current: ReturnType<typeof fixture>;
  let server: ReturnType<typeof createServer>;
  let base: string;
  beforeEach(async () => {
    current = fixture();
    server = createServer((req, res) => void current.app.http(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    jest.restoreAllMocks();
  });
  function send(path: string, bytes: string, secret = 'test-signature', age = 0, type = '') {
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const digest = createHmac('sha256', secret).update(`v0:${timestamp}:${bytes}`).digest('hex');
    return fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type':
          type ||
          (path.startsWith('/slack/events/')
            ? 'application/json'
            : 'application/x-www-form-urlencoded'),
        'X-Slack-Signature': `v0=${digest}`,
        'X-Slack-Request-Timestamp': timestamp,
      },
      body: bytes,
    });
  }
  const check = JSON.stringify({ type: 'url_verification', challenge: 'the-challenge' });
  const called = (end: string) => current.calls.filter(({ path }) => path.endsWith(end));

  it.each([
    { type: 'message_action', callback_id: 'librechat_ask', parent: undefined },
    { type: 'message_action', callback_id: 'librechat_ask', parent: '1.000001' },
    {
      type: 'block_actions',
      parent: '1.000001',
      actions: [
        {
          action_id: 'channel_run_cancel',
          value: JSON.stringify({ runId: 'run-a', revision: 'r1' }),
        },
      ],
    },
  ])(
    'answers redelivered $type with parent $parent where Slack can show the notice',
    async ({ parent, ...action }) => {
      current.setUnmapped();
      const notices: string[] = [];
      jest.spyOn(SlackClient.prototype, 'ephemeral').mockImplementation(async (_, notice) => {
        expect(notice).toMatchObject({ channel: 'C1', user: 'UACTOR' });
        expect(notice.thread_ts).toBe(parent);
        notices.push(notice.text);
      });
      const body = new URLSearchParams({
        payload: JSON.stringify({
          ...action,
          trigger_id: 'trigger',
          api_app_id: 'A1',
          team: { id: 'T1' },
          user: { id: 'UACTOR' },
          channel: { id: 'C1' },
          message: { ts: '2.000001', thread_ts: parent, text: 'Question' },
        }),
      }).toString();
      const deliver = () => send('/slack/interactions/org.a/A1', body);
      const replies = await Promise.all([deliver(), deliver()]);
      expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
      expect(notices).toEqual([expect.stringContaining('No agent is configured')]);
    },
  );

  it('keeps a native review open with guidance when its agent is gone', async () => {
    current.setUnmapped();
    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: 'view_submission',
        api_app_id: 'A1',
        team: { id: 'T1' },
        user: { id: 'UACTOR' },
        view: {
          callback_id: 'channel_native_review',
          private_metadata: JSON.stringify({ runId: 'run-a' }),
        },
      }),
    }).toString();
    const response = await send('/slack/interactions/org.a/A1', body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      response_action: 'update',
      view: {
        title: { text: 'Review unavailable' },
        blocks: [{ text: { text: expect.stringContaining('No agent is configured') } }],
      },
    });
  });

  it('returns the address check only when a saved secret signed it', async () => {
    current.setSigner({ signed: false });
    expect((await send('/slack/events/org.a', check)).status).toBe(401);
    current.setSigner({ signed: true, appId: 'A1' });
    const accepted = await send('/slack/events/org.a', check);
    expect(await accepted.json()).toEqual({ challenge: 'the-challenge' });
    expect(called('/signer')[1].body).toMatchObject({ tenantId: 'org.a', addressCheck: true });
    expect(called('/signer')[1].body).not.toHaveProperty('appId');
    /* Two apps hold the secret: Slack is shown a failure rather than a check nothing records. */
    current.setSigner({ signed: true });
    expect((await send('/slack/events/org.a', check)).status).toBe(401);
  });

  it('answers a kept address check in plain text, for an app that is being created', async () => {
    current.setSigner({ signed: false, held: true });
    const answer = await send('/slack/events/org.a', check);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await answer.text()).toBe('the-challenge');
    expect(called('/signer')[0].search).toBe('?heldChecks=1');
  });

  it('refuses what no saved app can have sent without asking the server', async () => {
    const command = await send('/slack/commands/org.a', 'command=%2Fagent&team_id=T1');
    const teamless = await send('/slack/interactions/org.a', 'payload=%7B%7D');
    const large = await send('/slack/events/org.a', check.padEnd(5 * 1024));
    const form = (payload: object) => `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const shortcut = form({ type: 'message_action', team: { id: 'T1' } });
    const interactions = '/slack/interactions/org.a';
    const others = await Promise.all([
      send(interactions, form({ type: 'block_actions', team: { id: 'T1' } })),
      send(interactions, shortcut, undefined, 301),
      send(interactions, shortcut, undefined, 0, 'text/plain'),
      send('/slack/events/org.a', JSON.stringify({ type: 'event_callback', team_id: 'T1' })),
      send('/slack/events/org.a', check, undefined, 301),
      send('/slack/events/org.a', check, undefined, 0, 'text/plain'),
    ]);
    expect(others.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401, 401]);
    const misaddressed = await send('/slack/interactions/org.a', check);
    const unsigned = await fetch(`${base}/slack/events/org.a`, { method: 'POST', body: check });
    const statuses = [command, teamless, large, misaddressed, unsigned].map(({ status }) => status);
    expect(statuses).toEqual([401, 401, 413, 401, 401]);
    expect(current.calls).toHaveLength(0);
  });

  it('refuses an over-wide form before looking up a workspace or app', async () => {
    const form = new URLSearchParams({ api_app_id: 'A1', command: '/agent' });
    for (let i = 0; i < 128; i++) form.append('extra', 'ignored');
    const result = await send('/slack/commands/org.a', form.toString());

    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: 'invalid_payload' });
    expect(current.calls).toHaveLength(0);
  });

  it('reports the check of an app address, and answers Slack when it cannot be recorded', async () => {
    const unrecorded = await send('/slack/events/org.a/A1', check);
    expect(await unrecorded.json()).toEqual({ challenge: 'the-challenge' });
    current.setSigner({ signed: true, appId: 'A1' });
    await send('/slack/events/org.a/A1', check);
    expect(called('/signer')[1].body).toMatchObject({ tenantId: 'org.a', appId: 'A1' });
    current.setSigner('stalls');
    const slow = await send('/slack/events/org.a/A1', check);
    expect(await slow.json()).toEqual({ challenge: 'the-challenge' });
  });

  it('checks an event against the app it names, and hides which apps exist', async () => {
    const forged = await send('/slack/events/org.a', JSON.stringify(envelope()), 'wrong');
    const gone = await send(
      '/slack/events/org.a',
      JSON.stringify({ ...envelope(), api_app_id: 'AGONE' }),
    );
    expect([forged.status, gone.status]).toEqual([401, 401]);
    expect(await forged.json()).toEqual(await gone.json());
    expect(called('/resolve')).toHaveLength(0);
    expect((await send('/slack/events/org.a', JSON.stringify(envelope()))).status).toBe(200);
    expect(called('/resolve')[0].body).toMatchObject({ appId: 'A1', tenantId: 'org.a' });
    expect(called('/signer')).toHaveLength(0);
  });

  it('asks who signed a shortcut that names no app, and refuses one two apps could own', async () => {
    /* A long message, repeated in its blocks, as large as a delivery may be. */
    const text = '\u754c'.repeat(40_000);
    const shortcut = `payload=${encodeURIComponent(
      JSON.stringify({
        type: 'message_action',
        callback_id: 'librechat_ask',
        trigger_id: 'trigger',
        team: { id: 'T1' },
        user: { id: 'UACTOR' },
        channel: { id: 'C1' },
        message: { ts: '1.000001', text, blocks: [{ type: 'section', text: { text } }] },
      }),
    )}`;
    current.setSigner({ signed: true });
    expect((await send('/slack/interactions/org.a', shortcut)).status).toBe(401);
    expect(called('/signer')[0].body).toMatchObject({ teamId: 'T1', addressCheck: false });
    expect(called('/resolve')).toHaveLength(0);
    current.setSigner({ signed: true, appId: 'A1' });
    current.setUnmapped();
    jest.spyOn(SlackClient.prototype, 'ephemeral').mockResolvedValue();
    expect((await send('/slack/interactions/org.a', shortcut)).status).toBe(200);
    expect(called('/resolve')[0].body).toMatchObject({ appId: 'A1', teamId: 'T1' });
  });
});
