import { createHmac } from 'node:crypto';
import { SocketModeClient } from '@slack/socket-mode';
import { createServer, request as httpRequest } from 'node:http';
import { DEFAULT_CHANNEL_GATEWAY_POLICY } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { ChannelBundle } from './types';
import { loadConfig, resolveGatewayConfig } from './config';
import { buildAskShortcutModal } from './shortcuts';
import { ChannelClient } from './client';
import { connectSocket } from './socket';
import { SlackClient } from './slack';
import { GatewayApp } from './app';

const bundle: ChannelBundle = {
  delivery: { maxDeliveryParts: 100 },
  gateway: { version: 1, ...DEFAULT_CHANNEL_GATEWAY_POLICY, transport: 'webhook' },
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
  credentials: { botToken: 'test-bot', signingSecret: 'test-signing' },
};
const envelope = (event: object = {}) => ({
  type: 'event_callback',
  event_id: 'E1',
  team_id: 'T1',
  api_app_id: 'A1',
  event: {
    type: 'app_mention',
    user: 'U1',
    channel: 'C1',
    ts: '1793000000.123456',
    text: '<@B1> hello',
    ...event,
  },
});
const callback = (
  action = 'channel_run_cancel',
  value = JSON.stringify({ runId: 'run', revision: 'r1' }),
) => ({
  type: 'block_actions',
  team: { id: 'T1' },
  api_app_id: 'A1',
  user: { id: 'U1' },
  channel: { id: 'C1' },
  container: { channel_id: 'C1' },
  actions: [{ action_id: action, value }],
});
const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function setup(env: NodeJS.ProcessEnv = {}) {
  const currentBundle: ChannelBundle = {
    ...bundle,
    gateway: {
      ...bundle.gateway,
      transport: env.SLACK_TRANSPORT === 'socket_mode' ? 'socket_mode' : 'webhook',
    },
  };
  const config = resolveGatewayConfig(
    loadConfig({
      CHANNEL_SERVICE_TOKEN: 'test-service',
      SLACK_TRANSPORT: 'webhook',
      CHANNEL_TENANT_ID: 'tenant',
      CHANNEL_ID: 'binding',
      ...env,
    }),
    currentBundle.gateway,
  );
  const backend = jest
    .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockImplementation(async (url) =>
      String(url).includes('/service/slack/')
        ? json(currentBundle)
        : json({ runId: 'run', duplicate: false }),
    );
  const slack = jest
    .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockImplementation(async () => json({ ok: true }));
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const app = new GatewayApp(
    config,
    new ChannelClient(config, backend),
    new SlackClient(config, undefined, slack),
    log,
  );
  if (config.SLACK_TRANSPORT === 'socket_mode')
    app.bindSocketApp(currentBundle.channel.slack.appId);
  return { app, backend, slack, log, config, bundle: currentBundle };
}
function askSubmission(channelId: string) {
  const modal = buildAskShortcutModal(
    { channelId, messageTs: '1.000001', threadTs: '1.000001' },
    'LibreChat',
  );
  return {
    type: 'view_submission',
    team: { id: 'T1' },
    api_app_id: 'A1',
    user: { id: 'U1' },
    view: {
      id: 'V1',
      callback_id: modal.callback_id,
      private_metadata: modal.private_metadata,
      state: { values: { ask_prompt: { question: { value: 'What happened?' } } } },
    },
  };
}
async function serve(app: GatewayApp, check: (base: string) => Promise<void>) {
  const server = createServer((request, response) => {
    void app.http(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await check(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
function signed(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    'Content-Type': 'application/json',
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature':
      'v0=' + createHmac('sha256', 'test-signing').update(`v0:${timestamp}:${body}`).digest('hex'),
  };
}

describe('durable Slack ingress', () => {
  test('does not acknowledge until admission has been durably confirmed', async () => {
    const { app, backend } = setup();
    let accept: (response: Response) => void = () => {};
    const admission = new Promise<Response>((resolve) => {
      accept = resolve;
    });
    backend.mockImplementation(async (url) =>
      String(url).includes('/service/slack/') ? json(bundle) : admission,
    );
    let acknowledged = false;
    const pending = app.dispatch(envelope(), false).then(() => {
      acknowledged = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(acknowledged).toBe(false);
    accept(json({ runId: 'run', duplicate: false }));
    await pending;
    expect(acknowledged).toBe(true);
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toMatchObject({
      input: 'hello',
      actor: { externalUserId: 'U1', teamId: 'T1', appId: 'A1' },
    });
  });

  test.each(['team_id', 'api_app_id'])('does not admit a foreign %s', async (field) => {
    const { app, backend } = setup();
    await expect(app.dispatch({ ...envelope(), [field]: 'foreign' }, false)).rejects.toThrow();
    expect(backend).toHaveBeenCalledTimes(1);
  });

  test('native Stop is constrained to its actor, thread and occurrence time', async () => {
    const { app, backend } = setup();
    await app.dispatch(
      envelope({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.123456',
      }),
      false,
    );
    expect(String(backend.mock.calls[1][0])).toContain('/runs/stop-thread');
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toEqual({
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      externalThreadKey: 'C1:1792999999.5',
      externalChannelId: 'C1',
      eventAt: 1793000001123,
    });
  });

  test('native Stop from an organization reaches the run of its workspace', async () => {
    const { app, backend, log } = setup();
    const stop = envelope({
      type: 'agent_session_stopped',
      thread_ts: '1792999999.5',
      event_ts: '1793000001.1',
    });
    await app.dispatch(
      { ...stop, team_id: 'E1', authorizations: [{ enterprise_id: 'E1', team_id: 'T1' }] },
      false,
    );
    expect(String(backend.mock.calls[1][0])).toContain('/runs/stop-thread');
    expect(JSON.parse(String(backend.mock.calls[1][1]?.body))).toMatchObject({
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('native Stop remains available when native emission is disabled', async () => {
    const { app, backend } = setup();
    await app.dispatch(
      envelope({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.1',
      }),
      false,
    );
    expect(backend).toHaveBeenCalledTimes(2);
    expect(String(backend.mock.calls[1][0])).toContain('/runs/stop-thread');
  });

  test.each([400, 403])('native Stop reports a safe diagnostic for backend %i', async (status) => {
    const { app, backend, log } = setup();
    backend.mockImplementation(async (url) =>
      String(url).includes('/service/slack/')
        ? json(bundle)
        : json({ error: 'private stop content' }, status),
    );
    const dispatch = app.dispatch(
      envelope({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.1',
      }),
      false,
    );
    if (status === 400) await expect(dispatch).rejects.toThrow();
    else await dispatch;
    expect(log.warn.mock.calls.filter(([name]) => name !== 'slack_event')).toEqual([
      [status === 400 ? 'native_stop_invalid_request' : 'native_stop_forbidden'],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private');
  });

  test('native Stop malformed envelope and binding errors are distinguishable without payload logging', async () => {
    const { app, log } = setup();
    const stop = envelope({
      type: 'agent_session_stopped',
      thread_ts: '1792999999.5',
      event_ts: '1793000001.1',
    });
    await expect(app.dispatch({ ...stop, team_id: 'foreign' }, false)).rejects.toThrow();
    await expect(app.dispatch({ ...stop, event_id: undefined }, false)).rejects.toThrow();
    await expect(
      app.dispatch(envelope({ type: 'agent_session_stopped', event_ts: '1793000001.1' }), false),
    ).rejects.toThrow();
    expect(log.warn.mock.calls.filter(([name]) => name !== 'slack_event')).toEqual([
      [
        'native_stop_binding_rejected',
        { app: 'match', team: 'other', contextTeam: 'missing', authorizedTeam: 'missing' },
      ],
      ['native_stop_envelope_rejected'],
      ['native_stop_event_rejected'],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('foreign');
  });

  test('a rejected native Stop says how its workspace was named, without any ID', async () => {
    const { app, log } = setup();
    const stop = envelope({
      type: 'agent_session_stopped',
      thread_ts: '1792999999.5',
      event_ts: '1793000001.1',
    });
    await expect(
      app.dispatch(
        {
          ...stop,
          team_id: 'E0ORG',
          context_team_id: 'T1',
          authorizations: [{ enterprise_id: 'E0ORG', team_id: 'T0AWAY' }],
        },
        false,
      ),
    ).rejects.toThrow();
    expect(log.warn.mock.calls).toEqual([
      [
        'native_stop_binding_rejected',
        { app: 'match', team: 'organization', contextTeam: 'match', authorizedTeam: 'other' },
      ],
      ['slack_event', { type: 'agent_session_stopped', app: 'A1', decision: 'failed' }],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/E0ORG|T0AWAY/);
  });

  test.each(['1793000000.1', '1793000010.1'])(
    'forwards future Stop %s immediately with its original occurrence time for durable service normalization',
    async (event_ts) => {
      const { app, backend } = setup();
      jest.spyOn(Date, 'now').mockReturnValue(1793000000000);
      await app.dispatch(
        envelope({ type: 'agent_session_stopped', thread_ts: '1792999999.5', event_ts }),
        false,
      );
      expect(JSON.parse(String(backend.mock.calls[1][1]?.body)).eventAt).toBe(
        Math.floor(Number(event_ts) * 1000),
      );
    },
  );

  test('already-aborted Stop does not reach the backend', async () => {
    const { app, backend } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      app.dispatch(
        envelope({
          type: 'agent_session_stopped',
          thread_ts: '1792999999.5',
          event_ts: '1793000001.1',
        }),
        false,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(backend).not.toHaveBeenCalled();
  });

  test('Socket Mode leaves rejected Stop unacknowledged for redelivery', async () => {
    const { app, backend, log, config, bundle } = setup({
      SLACK_TRANSPORT: 'socket_mode',
      SLACK_APP_TOKEN: 'test-app',
    });
    backend.mockImplementation(async (url) =>
      String(url).includes('/service/slack/')
        ? json(bundle)
        : json({ error: 'invalid_run_action' }, 400),
    );
    jest.spyOn(SocketModeClient.prototype, 'start').mockResolvedValue({ ok: true });
    jest.spyOn(SocketModeClient.prototype, 'disconnect').mockResolvedValue(undefined);
    const controller = new AbortController();
    const { socket } = await connectSocket(config, app, 'A1', log, controller.signal);
    socket.emit(
      'ws_message',
      JSON.stringify({ type: 'hello', connection_info: { app_id: 'A1' } }),
      false,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const ack = jest.fn().mockResolvedValue(undefined);
    socket.emit('slack_event', {
      type: 'events_api',
      envelope_id: 'stop',
      body: envelope({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.1',
      }),
      ack,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(ack).not.toHaveBeenCalled();
    expect(log.warn.mock.calls).toContainEqual(['native_stop_invalid_request']);
    expect(log.warn.mock.calls).toContainEqual(['slack_socket_delivery_not_accepted']);
    controller.abort();
  });

  test('asks the sender alone to sign in again and runs nothing', async () => {
    const { app, backend, slack } = setup();
    const url = 'https://chat.example/background-sign-in';
    backend.mockImplementation(async (target) =>
      String(target).includes('/service/slack/')
        ? json(bundle)
        : json({ error: 'channel_sign_in_required', url }, 403),
    );
    await app.dispatch(envelope(), false);

    expect(slack).toHaveBeenCalledTimes(1);
    expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
    expect(decodeURIComponent(String(slack.mock.calls[0][1]?.body))).toContain(url);
    expect(backend.mock.calls.some(([target]) => String(target).includes('/identity/'))).toBe(
      false,
    );
  });

  test.each(['http://evil.test/x', 'javascript:alert(1)', undefined])(
    'never shows a sign-in address it cannot trust: %s',
    async (url) => {
      const { app, backend, slack } = setup();
      backend.mockImplementation(async (target) =>
        String(target).includes('/service/slack/')
          ? json(bundle)
          : json({ error: 'channel_sign_in_required', url }, 403),
      );

      await expect(app.dispatch(envelope(), false)).rejects.toThrow();
      expect(slack).not.toHaveBeenCalled();
    },
  );

  const hostedFile = {
    id: 'F1',
    name: 'growth.csv',
    mimetype: 'text/csv',
    size: 42,
    url_private_download: 'https://files.slack.com/files-pri/T1-F1/growth.csv',
  };

  describe('a message with a file', () => {
    const shared = (text: string, files: unknown[] = [hostedFile]) =>
      envelope({
        type: 'message',
        channel_type: 'im',
        subtype: 'file_share',
        thread_ts: '1792999999.5',
        files,
        text,
      });
    const admissions = (backend: ReturnType<typeof setup>['backend']) =>
      backend.mock.calls.filter(([url]) => String(url).endsWith('/runs'));

    test('admits Slack-hosted files on both text and file-only messages without pre-admit notice', async () => {
      const { app, backend, slack } = setup();
      await app.dispatch(shared('Which month was best?'), false);
      expect(admissions(backend)).toHaveLength(1);
      expect(JSON.parse(String(admissions(backend)[0][1]?.body))).toMatchObject({
        input: 'Which month was best?',
        files: [expect.objectContaining({ externalFileId: 'F1', filename: 'growth.csv' })],
      });
      expect(slack).not.toHaveBeenCalled();

      await app.dispatch(shared(''), false);
      expect(admissions(backend)).toHaveLength(2);
      expect(JSON.parse(String(admissions(backend)[1][1]?.body))).toMatchObject({
        input: '',
        files: [expect.objectContaining({ externalFileId: 'F1' })],
      });
      expect(slack).not.toHaveBeenCalled();
    });

    test('runs text and notifies sender once when only external/unreadable attachments are present', async () => {
      const { app, backend, slack } = setup();
      const external = shared('Which month was best?', [{ id: 'F1', mode: 'external' }]);
      await app.dispatch(external, false);
      expect(admissions(backend)).toHaveLength(1);
      expect(String(slack.mock.calls[0][0])).toContain('chat.postEphemeral');
      const sent = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
      expect(sent.get('thread_ts')).toBe('1792999999.5');
      expect(sent.get('text')).toContain('only your message');
      backend.mockImplementation(async (url) =>
        String(url).includes('/service/slack/')
          ? json(bundle)
          : json({ runId: 'run', duplicate: true }),
      );
      await app.dispatch(external, false);
      expect(slack).toHaveBeenCalledTimes(1);
    });

    test('without text and only external attachments starts no run and sends notice', async () => {
      const { app, backend, slack } = setup();
      const message = shared('', [{ id: 'F1', mode: 'external' }]);
      await app.dispatch({ ...message, event: { ...message.event, thread_ts: undefined } }, false);
      expect(String(slack.mock.calls[0][1]?.body)).not.toContain('thread_ts');
      expect(admissions(backend)).toHaveLength(0);
      expect(slack).toHaveBeenCalledTimes(1);
    });

    test('is acknowledged when only the notice failed', async () => {
      const { app, backend, slack, log } = setup();
      slack.mockImplementation(async () => json({ ok: false, error: 'channel_not_found' }));
      await app.dispatch(shared('Which month was best?', [{ id: 'F1', mode: 'external' }]), false);
      expect(admissions(backend)).toHaveLength(1);
      expect(log.warn.mock.calls).toEqual([
        ['slack_private_reply_refused', { reason: 'channel_not_found' }],
        ['slack_notice_undelivered', { reason: 'channel_not_found' }],
      ]);
    });
  });

  test.each([
    { text: 'hello', files: [], attachments: false },
    { text: 'hello', files: [{ id: 'F1', mode: 'external' }], attachments: true },
    { text: 'hello', files: [hostedFile], attachments: true },
    { text: '', files: [hostedFile], attachments: true },
  ])(
    'link_required offers only nonempty text for replay %#',
    async ({ text, files, attachments }) => {
      const { app, backend, slack } = setup();
      backend.mockImplementation(async (url) => {
        if (String(url).includes('/service/slack/')) return json(bundle);
        if (String(url).endsWith('/runs')) return json({ error: 'channel_link_required' }, 403);
        if (String(url).endsWith('/identity/U1')) return json({ ok: true, value: null });
        return json({
          ok: true,
          value: {
            url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
            expiresAtMs: Date.now() + 60000,
          },
        });
      });
      await app.dispatch(envelope({ text: '<@B1> ' + text, files }), false);
      const ephemerals = slack.mock.calls.filter(([url]) =>
        String(url).includes('chat.postEphemeral'),
      );
      expect(ephemerals).toHaveLength(1);
      const ticketCall = backend.mock.calls.find(([url]) => String(url).endsWith('/ticket'));
      const ticket = JSON.parse(String(ticketCall?.[1]?.body));
      expect(ticket.originExternalChannelId).toBe('C1');
      if (!text) {
        expect(ticket.pendingPrompt).toBeUndefined();
        return;
      }
      expect(ticket.pendingPrompt).toMatchObject({ externalChannelId: 'C1', input: text });
      expect(ticket.pendingPrompt.attachments).toBe(attachments || undefined);
      expect(ticket.pendingPrompt.files).toBeUndefined();
    },
  );

  test.each([{ error: 'forbidden' }, { error: 'expired' }, { message: 'channel_link_required' }])(
    'does not reinterpret arbitrary 403 as linking %p',
    async (failure) => {
      const { app, backend, slack } = setup();
      backend.mockImplementation(async (url) =>
        String(url).includes('/service/slack/') ? json(bundle) : json(failure, 403),
      );
      await expect(app.dispatch(envelope(), false)).rejects.toThrow();
      expect(slack).not.toHaveBeenCalled();
      expect(backend).toHaveBeenCalledTimes(2);
    },
  );

  test('rejects foreign interaction workspace/app and mismatched container', async () => {
    const { app, backend } = setup();
    for (const body of [
      { ...callback(), team: { id: 'other' } },
      { ...callback(), api_app_id: 'other' },
      { ...callback(), container: { channel_id: 'other' } },
    ])
      await expect(app.dispatch(body, true)).rejects.toThrow();
    expect(backend.mock.calls.every(([url]) => String(url).includes('/service/slack/'))).toBe(true);
  });

  test.each([0, 1, 2])(
    'acknowledges presentation link %i without executing a control',
    async (index) => {
      const { app, backend, slack } = setup();
      await expect(
        app.dispatch(
          callback(`channel_presentation_link_${index}`, 'untrusted control payload'),
          true,
        ),
      ).resolves.toBeUndefined();
      expect(backend).toHaveBeenCalledTimes(1);
      expect(String(backend.mock.calls[0][0])).toContain('/service/slack/');
      expect(slack).not.toHaveBeenCalled();
    },
  );

  test('stale controls cannot cancel work', async () => {
    const { app, backend, slack } = setup();
    await app.dispatch(
      callback('channel_run_cancel', JSON.stringify({ runId: 'run', revision: 'old' })),
      true,
    );
    expect(backend).toHaveBeenCalledTimes(1);
    expect(slack).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['the message', { message: { thread_ts: '1793000000.000001' } }, 'r1'],
    ['its container', { container: { channel_id: 'C1', thread_ts: '1793000000.000001' } }, 'r1'],
    ['the message, for a stale button', { message: { thread_ts: '1793000000.000001' } }, 'old'],
  ])('answers a Stop in the thread named by %s', async (_source, where, revision) => {
    const { app, backend, slack } = setup();
    backend.mockImplementation(async (url) =>
      json(String(url).includes('/service/slack/') ? bundle : { cancellationRequested: true }),
    );
    const value = JSON.stringify({ runId: 'run', revision });
    await app.dispatch({ ...callback('channel_run_cancel', value), ...where }, true);
    const [[url, init]] = slack.mock.calls;
    expect(String(url)).toContain('chat.postEphemeral');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('thread_ts')).toBe('1793000000.000001');
    expect(body.get('text')).toContain('this thread');
  });

  test('answers a button outside a thread in the conversation itself', async () => {
    const { app, slack } = setup();
    await app.dispatch(
      callback('channel_run_cancel', JSON.stringify({ runId: 'run', revision: 'old' })),
      true,
    );
    const body = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
    expect(body.has('thread_ts')).toBe(false);
  });

  test('retries a failed run through the service endpoint and reports duplicate clicks privately in thread', async () => {
    const { app, backend, slack } = setup();
    backend
      .mockResolvedValueOnce(json(bundle))
      .mockResolvedValueOnce(json({ runId: 'run-2', duplicate: false }, 201))
      .mockResolvedValueOnce(json(bundle))
      .mockResolvedValueOnce(json({ runId: 'run-2', duplicate: true }, 200));
    const retryAction = {
      ...callback('channel_run_retry', JSON.stringify({ runId: 'run-1', revision: 'r1' })),
      message: { thread_ts: '1793000000.000001' },
    };
    await app.dispatch(retryAction, true);
    await app.dispatch(retryAction, true);
    const retryCalls = backend.mock.calls.filter(([url]) =>
      String(url).endsWith('/runs/run-1/retry'),
    );
    expect(retryCalls).toHaveLength(2);
    expect(JSON.parse(String(retryCalls[0][1]?.body))).toEqual({
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      revision: 'r1',
      externalChannelId: 'C1',
    });
    expect(
      slack.mock.calls.map(([, init]) => new URLSearchParams(String(init?.body)).get('text')),
    ).toEqual(['Retrying your request.', 'This request is already being retried.']);
    expect(
      slack.mock.calls.map(([, init]) => new URLSearchParams(String(init?.body)).get('thread_ts')),
    ).toEqual(['1793000000.000001', '1793000000.000001']);
  });

  test('asks LibreChat to post a private answer for the person who pressed', async () => {
    const { app, backend, slack } = setup();
    backend
      .mockResolvedValueOnce(json(bundle))
      .mockResolvedValueOnce(json({ error: 'channel_action_forbidden' }, 403));
    await app.dispatch(
      callback('channel_run_post', JSON.stringify({ runId: 'run-1', revision: 'r1' })),
      true,
    );
    const [url, init] = backend.mock.calls[1];
    expect(String(url)).toMatch(/\/runs\/run-1\/post$/);
    expect(JSON.parse(String(init?.body))).toEqual({
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      revision: 'r1',
    });
    const said = new URLSearchParams(String(slack.mock.calls[0][1]?.body));
    expect(said.get('user')).toBe('U1');
    expect(said.get('text')).toBe('Only the person who asked can post this answer.');
  });

  test('keeps overload unacknowledged rather than queueing memory', async () => {
    const { app, backend } = setup();
    let release: (response: Response) => void = () => {};
    const waiting = new Promise<Response>((resolve) => {
      release = resolve;
    });
    backend.mockImplementation(async () => waiting.then(() => json(bundle)));
    const pending = Array.from({ length: 64 }, () =>
      app.dispatch(envelope({ bot_id: 'bot' }), false),
    );
    await expect(app.dispatch(envelope(), false)).rejects.toThrow('capacity');
    expect(backend).toHaveBeenCalledTimes(64);
    release(json(bundle));
    await Promise.all(pending);
    backend.mockImplementation(async () => json(bundle));
    await expect(app.dispatch(envelope({ bot_id: 'bot' }), false)).resolves.toBeUndefined();
  });
});

test.each([
  ['a direct chat of two other people, to link', 'D9', { error: 'channel_link_required' }],
  [
    'a direct chat of two other people, to sign in',
    'D9',
    { error: 'channel_sign_in_required', url: 'https://chat.example/sign-in' },
  ],
  ['a channel the app is not in, to link', 'C9', { error: 'channel_link_required' }],
])('shows in the Ask window that Slack refused the notice: %s', async (_name, channel, refused) => {
  const { app, backend, slack, bundle } = setup();
  const ticket = {
    linkId: 'link',
    attempt: 'b'.repeat(64),
    url: `https://chat.example/channels/link#${'a'.repeat(43)}`,
    expiresAtMs: Date.now() + 60_000,
  };
  backend.mockImplementation(async (url) => {
    const target = String(url);
    if (target.includes('/service/slack/')) return json(bundle);
    if (target.endsWith('/runs')) return json(refused, 403);
    return json({ ok: true, value: target.endsWith('/ticket') ? ticket : null });
  });
  slack.mockImplementation(async (url) => {
    if (String(url).includes('conversations.open'))
      return json({ ok: true, channel: { id: 'D1' } });
    return json(
      String(url).includes('chat.post') ? { ok: false, error: 'channel_not_found' } : { ok: true },
    );
  });
  const submission = askSubmission(channel);
  const shown = {
    response_action: 'errors',
    errors: { ask_prompt: expect.stringContaining('direct message') },
  };
  const submit = () => app.dispatch(submission, true, undefined, bundle);
  await expect(Promise.all([submit(), submit()])).resolves.toEqual([shown, shown]);
  // The window stays open, so its next submit is answered the same way.
  await expect(app.dispatch(submission, true, undefined, bundle)).resolves.toEqual(shown);
});

test.each(['D9', 'C9'])(
  'answers an Ask from %s, where the app is not, in the own chat with the app',
  async (channel) => {
    const { app, backend, slack, bundle } = setup();
    backend.mockImplementation(async (url) => {
      const target = String(url);
      if (target.includes('/service/slack/')) return json(bundle);
      if (target.endsWith('/runs'))
        return json({ error: 'channel_sign_in_required', url: 'https://chat.example/in' }, 403);
      return json({ ok: true, value: null });
    });
    slack.mockImplementation(async (url, init) => {
      if (String(url).includes('conversations.open'))
        return json({ ok: true, channel: { id: 'D1' } });
      const to = new URLSearchParams(String(init?.body)).get('channel');
      return json(
        to === 'D1'
          ? { ok: true, channel: to, ts: '2.000002' }
          : { ok: false, error: 'channel_not_found' },
      );
    });
    await expect(app.dispatch(askSubmission(channel), true, undefined, bundle)).resolves.toBe(
      undefined,
    );
    const sent = new URLSearchParams(String(slack.mock.calls.at(-1)?.[1]?.body));
    expect(sent.get('channel')).toBe('D1');
    expect(sent.get('blocks')).toContain('channel_sign_in_open');
  },
);

describe('signed webhook boundary', () => {
  test('a Socket process cannot replace its authenticated app binding in place', () => {
    const { app } = setup({ SLACK_TRANSPORT: 'socket_mode', SLACK_APP_TOKEN: 'test-app' });
    app.ready = true;
    app.connected = true;
    expect(() => app.bindSocketApp('A2')).toThrow('restart required');
    expect(app.ready).toBe(false);
    expect(app.connected).toBe(false);
  });
  test.each([
    ['webhook', false, false, 503],
    ['webhook', true, false, 200],
    ['socket_mode', false, true, 503],
    ['socket_mode', true, false, 503],
    ['socket_mode', true, true, 200],
  ] as const)(
    'shares truthful readiness for %s ready=%s connected=%s',
    async (transport, ready, connected, status) => {
      const { app } = setup({ SLACK_TRANSPORT: transport, SLACK_APP_TOKEN: 'test-app' });
      app.ready = ready;
      app.connected = connected;
      await serve(app, async (base) => {
        for (const path of ['/healthz', '/readyz']) {
          const response = await fetch(base + path);
          expect(response.status).toBe(status);
          expect(await response.json()).toEqual({ status: status === 200 ? 'ready' : 'not_ready' });
        }
        expect((await fetch(base + '/livez')).status).toBe(200);
      });
    },
  );
  test('does not echo a challenge after the ingress deadline expires during channel lookup', async () => {
    const { app, backend } = setup();
    backend.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      return json(bundle);
    });
    await serve(app, async (base) => {
      const body = JSON.stringify({ type: 'url_verification', challenge: 'too-late' });
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body),
        body,
      });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('too-late');
    });
  });
  test('echoes only an authenticated installation challenge without admitting a run', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      const body = JSON.stringify({ type: 'url_verification', challenge: 'verified-challenge' });
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body),
        body,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ challenge: 'verified-challenge' });
      const tampered = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body + 'changed'),
        body,
      });
      expect(tampered.status).toBe(401);
    });
    expect(backend.mock.calls.every(([url]) => String(url).includes('/service/slack/'))).toBe(true);
  });

  test('fails closed and becomes unhealthy if the current server policy changes ingress', async () => {
    const { app, backend, bundle: current } = setup();
    app.ready = true;
    backend.mockImplementation(async () =>
      json({ ...current, gateway: { ...current.gateway, transport: 'socket_mode' } }),
    );
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope());
      expect(
        (
          await fetch(base + '/slack/events/tenant/binding', {
            method: 'POST',
            headers: signed(body),
            body,
          })
        ).status,
      ).toBe(503);
      expect((await fetch(base + '/healthz')).status).toBe(503);
      expect((await fetch(base + '/readyz')).status).toBe(503);
    });
    expect(backend).toHaveBeenCalledTimes(1);
  });

  test('rejects unsigned installation challenges before echoing their payload', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'must-authenticate-first' }),
      });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain('must-authenticate-first');
      expect(backend).toHaveBeenCalledTimes(1);
    });
  });

  test('HTTP leaves rejected Stop retryable rather than acknowledging it', async () => {
    const { app, backend } = setup();
    backend.mockImplementation(async (url) =>
      String(url).includes('/service/slack/')
        ? json(bundle)
        : json({ error: 'invalid_run_action' }, 400),
    );
    await serve(app, async (base) => {
      const body = JSON.stringify(
        envelope({
          type: 'agent_session_stopped',
          thread_ts: '1792999999.5',
          event_ts: '1793000001.1',
        }),
      );
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body),
        body,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'delivery_not_accepted' });
    });
  });
  test('bounds incomplete incoming bodies by the acknowledgement deadline', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      let request: ReturnType<typeof httpRequest> | undefined;
      const response = new Promise<number | string>((resolve) => {
        request = httpRequest(
          base + '/slack/events/tenant/binding',
          { method: 'POST', headers: { 'Content-Type': 'application/json' } },
          (incoming) => {
            incoming.resume();
            resolve(incoming.statusCode ?? 0);
          },
        );
        request.on('error', () => resolve('closed'));
        request.write('{');
      });
      const result = await Promise.race([
        response,
        new Promise<string>((resolve) => setTimeout(() => resolve('stalled'), 2600)),
      ]);
      request?.destroy();
      expect(result).not.toBe('stalled');
      expect(backend).not.toHaveBeenCalled();
    });
  });

  test('bounds webhook capacity before backend channel lookup', async () => {
    const { app, backend } = setup();
    let release: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.mockImplementation(async () => {
      await waiting;
      return json(bundle);
    });
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope({ bot_id: 'bot' }));
      const pending = Array.from({ length: 65 }, () =>
        fetch(base + '/slack/events/tenant/binding', {
          method: 'POST',
          headers: signed(body),
          body,
        }),
      );
      for (let i = 0; i < 100 && backend.mock.calls.length < 64; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const lookups = backend.mock.calls.length;
      release();
      const results = await Promise.all(pending);
      await Promise.all(results.map((result) => result.arrayBuffer()));
      expect(lookups).toBeLessThanOrEqual(64);
      expect(results.filter((result) => result.status === 503)).toHaveLength(1);
    });
  });

  test('rejects unsigned/tampered requests without admitting work', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope());
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body + 'tampered'),
        body,
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_signature' });
    });
    expect(backend.mock.calls.every(([url]) => String(url).includes('/service/slack/'))).toBe(true);
  });

  test('accepts exact signed payload only after durable admission', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope());
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body),
        body,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    });
    expect(backend.mock.calls.filter(([url]) => String(url).endsWith('/runs'))).toHaveLength(1);
  });

  test('requires exact configured route and rejects webhook use in Socket Mode', async () => {
    const { app, backend } = setup({ SLACK_TRANSPORT: 'socket_mode', SLACK_APP_TOKEN: 'test-app' });
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope());
      for (const path of ['/slack/events/tenant/binding', '/slack/events/other/binding'])
        expect(
          (await fetch(base + path, { method: 'POST', headers: signed(body), body })).status,
        ).toBe(404);
    });
    expect(backend).not.toHaveBeenCalled();
  });

  test('failed admission returns retryable HTTP failure, not false success', async () => {
    const { app, backend, log } = setup();
    backend.mockImplementation(async (url) =>
      String(url).includes('/service/slack/')
        ? json(bundle)
        : json({ error: 'private-secret-details' }, 500),
    );
    await serve(app, async (base) => {
      const body = JSON.stringify(envelope());
      const response = await fetch(base + '/slack/events/tenant/binding', {
        method: 'POST',
        headers: signed(body),
        body,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'delivery_not_accepted' });
    });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private-secret-details');
  });

  test('interactions require signed form encoding and one payload', async () => {
    const { app, backend } = setup();
    await serve(app, async (base) => {
      const body = JSON.stringify(callback());
      expect(
        (
          await fetch(base + '/slack/interactions/tenant/binding', {
            method: 'POST',
            headers: signed(body),
            body,
          })
        ).status,
      ).toBe(400);
      const form = new URLSearchParams({
        payload: JSON.stringify(callback('channel_link_open')),
      }).toString();
      const response = await fetch(base + '/slack/interactions/tenant/binding', {
        method: 'POST',
        headers: { ...signed(form), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      expect(response.status).toBe(200);
    });
    expect(backend.mock.calls.every(([url]) => String(url).includes('/service/slack/'))).toBe(true);
  });
});

test.each([false, true])(
  'pending modal work owns ingress capacity until settlement (failure=%s)',
  async (fail) => {
    const { app, backend } = setup();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const reference = {
      runId: 'run',
      revision: 'r1',
      actionId: 'action',
      channelId: 'C1',
      actorId: 'U1',
      expiresAt: Date.now() + 60000,
    };
    backend.mockImplementation(async () => {
      reads++;
      await waiting;
      if (fail) throw new Error('outage');
      return json({
        actionId: 'action',
        pendingAction: {
          actionId: 'action',
          expiresAt: reference.expiresAt,
          payload: { type: 'ask_user_question', question: { question: 'Answer this' } },
        },
      });
    });
    const body = {
      type: 'view_submission',
      team: { id: 'T1' },
      api_app_id: 'A1',
      user: { id: 'U1' },
      view: {
        callback_id: 'channel_native_review',
        private_metadata: JSON.stringify(reference),
        state: { values: {} },
      },
    };
    const pending = Array.from({ length: 64 }, () => app.dispatch(body, true, undefined, bundle));
    for (let attempt = 0; attempt < 20 && reads < 64; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      expect(reads).toBe(64);
      await expect(app.dispatch(envelope(), false, undefined, bundle)).rejects.toThrow('capacity');
    } finally {
      release();
      await Promise.all(pending);
    }
    await expect(
      app.dispatch(envelope({ bot_id: 'bot' }), false, undefined, bundle),
    ).resolves.toBeUndefined();
  },
);

test('dispatches assistant_thread_started to set suggested prompts only when authorized and skips prompts on context_changed', async () => {
  const { app, backend, slack } = setup();
  const started = {
    type: 'event_callback',
    event_id: 'E-assist-started',
    team_id: 'T1',
    api_app_id: 'A1',
    event: {
      type: 'assistant_thread_started',
      event_ts: '1793000001.000100',
      assistant_thread: {
        user_id: 'U1',
        channel_id: 'D1',
        thread_ts: '1793000001.000100',
        context: { channel_id: 'C100', team_id: 'T1' },
      },
    },
  };
  const nativeBundle = { ...bundle, gateway: { ...bundle.gateway, nativeSessions: true } };

  backend.mockResolvedValueOnce(
    json({
      authorized: true,
      agentName: 'Helper',
      suggestedPrompts: [{ title: 'Check alerts', message: 'Check alerts' }],
    }),
  );
  slack.mockResolvedValueOnce(json({ ok: true }));
  await app.dispatch(started, false, undefined, nativeBundle);
  expect(String(backend.mock.calls[0][0])).toContain('/assistant/thread');
  expect(slack).toHaveBeenCalledTimes(1);
  expect(String(slack.mock.calls[0][0])).toContain('assistant.threads.setSuggestedPrompts');

  // Unauthorized actor receives no suggested prompts and triggers zero Slack writes.
  backend.mockResolvedValueOnce(json({ authorized: false }));
  await app.dispatch(started, false, undefined, nativeBundle);
  expect(slack).toHaveBeenCalledTimes(1);

  // context_changed updates backend context without calling setSuggestedPrompts.
  backend.mockResolvedValueOnce(json({ authorized: true }));
  await app.dispatch(
    {
      ...started,
      event_id: 'E-assist-ctx',
      event: {
        ...started.event,
        type: 'assistant_thread_context_changed',
        assistant_thread: {
          ...started.event.assistant_thread,
          context: { channel_id: 'C200', team_id: 'T1' },
        },
      },
    },
    false,
    undefined,
    nativeBundle,
  );
  expect(slack).toHaveBeenCalledTimes(1);
});
