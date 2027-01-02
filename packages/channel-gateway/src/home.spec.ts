import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import {
  channelConfigSchema,
  channelGatewayWirePolicySchema,
  sharedSlackGatewayPolicySchema,
} from 'librechat-data-provider';
import type {
  SharedSlackGatewayBootstrap,
  SlackAgentSwitchResult,
  SlackHomeSnapshot,
} from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import { HOME_ACTION_IDS, buildAgentPickerResponse, buildAppHomeView } from './home';
import { WorkspaceClient } from './shared/client';
import { SharedGatewayApp } from './shared/app';
import { loadBootstrap } from './config';
import { slack } from './providers';

const settings: SharedSlackGatewayBootstrap = {
  gateway: channelGatewayWirePolicySchema.parse({
    ...channelConfigSchema.parse({ transport: 'webhook', nativeSessions: true }),
    version: 1,
  }),
  messageAdapter: false,
  workers: sharedSlackGatewayPolicySchema.parse({ ingressConcurrency: 2 }),
};

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function sign(raw: string, secret = 'test-signature') {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig };
}

describe('Slack App Home view and agent picker builders', () => {
  it('renders plain_text-only blocks so untrusted agent/account strings cannot inject mrkdwn', () => {
    const view = buildAppHomeView({
      linked: true,
      accountLabel: '<!channel> *Alice*',
      nativeSessions: true,
      activeChannelId: 'ch-1',
      agents: [
        {
          channelId: 'ch-1',
          agentId: 'a1',
          name: '<!here> <https://evil.example|Click>',
          description: '*bold* description',
          linked: true,
          selected: true,
          isDefault: true,
        },
        {
          channelId: 'ch-2',
          agentId: 'a2',
          name: 'Helper',
          linked: false,
          selected: false,
        },
      ],
      recentThreads: [
        {
          runId: 'r1',
          channelId: 'ch-1',
          agentName: 'Agent 1',
          externalChannelId: 'D1',
          externalThreadKey: 'D1:1.001',
          state: 'delivered',
          updatedAt: Date.UTC(2026, 5, 1, 12, 0),
          url: 'https://chat.example/c/conv-1',
        },
      ],
    });
    expect(view.type).toBe('home');
    expect(JSON.stringify(view)).not.toContain('"type":"mrkdwn"');
    expect(JSON.stringify(view)).toContain(HOME_ACTION_IDS.SELECT_HOME);
    expect(JSON.stringify(view)).toContain('https://chat.example/c/conv-1');
  });

  it('uses appTitle across the unlinked App Home view', () => {
    const view = buildAppHomeView(
      {
        linked: false,
        nativeSessions: true,
        agents: [],
        recentThreads: [],
      },
      'Acme Chat',
    );
    const serialized = JSON.stringify(view);
    expect(serialized).toContain('Status: Not connected to your Acme Chat account yet.');
    expect(serialized).toContain('link your Acme Chat account');
    expect(serialized).not.toContain('LibreChat');
  });

  it('switches to a static_select dropdown when more than 8 agents are authorized', () => {
    const agents = Array.from({ length: 10 }, (_, i) => ({
      channelId: `ch-${i}`,
      agentId: `a-${i}`,
      name: `Agent ${i}`,
      linked: true,
      selected: i === 0,
      isDefault: i === 0,
    }));
    const view = buildAppHomeView({
      linked: true,
      nativeSessions: true,
      activeChannelId: 'ch-0',
      agents,
      recentThreads: [],
    });
    expect(JSON.stringify(view)).toContain('"type":"static_select"');
  });

  it('builds ephemeral inline picker for /agent results', () => {
    const res = buildAgentPickerResponse({
      ok: true,
      selected: {
        channelId: 'ch-2',
        agentId: 'a2',
        name: 'Code Helper',
        linked: false,
        selected: true,
      },
      agents: [
        {
          channelId: 'ch-1',
          agentId: 'a1',
          name: 'General',
          linked: true,
          selected: false,
          isDefault: true,
        },
        { channelId: 'ch-2', agentId: 'a2', name: 'Code Helper', linked: false, selected: true },
      ],
    });
    expect(res.response_type).toBe('ephemeral');
    expect(res.text).toContain('Code Helper');
    expect(res.text).toContain('first message');
    expect(JSON.stringify(res.blocks)).toContain(HOME_ACTION_IDS.SELECT_INLINE);
    expect(JSON.stringify(res.blocks)).toContain(HOME_ACTION_IDS.RESET_INLINE);

    // Sole selected non-default agent still renders the Clear selection reset action
    const soleNonDefault = buildAgentPickerResponse({
      ok: true,
      selected: {
        channelId: 'ch-2',
        agentId: 'a2',
        name: 'Only Agent',
        linked: true,
        selected: true,
      },
      agents: [
        { channelId: 'ch-2', agentId: 'a2', name: 'Only Agent', linked: true, selected: true },
      ],
    });
    expect(JSON.stringify(soleNonDefault.blocks)).not.toContain(HOME_ACTION_IDS.SELECT_INLINE);
    expect(JSON.stringify(soleNonDefault.blocks)).toContain(HOME_ACTION_IDS.RESET_INLINE);
    expect(JSON.stringify(soleNonDefault.blocks)).toContain('Clear selection');
  });
});

describe('SharedGatewayApp App Home and /agent slash command integration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('handles app_home_opened (home and messages tabs), /agent command, and interactive agent switching', async () => {
    const bootstrap = loadBootstrap({
      CHANNEL_SERVICE_TOKEN: 'test-service-token-32-characters-minimum',
    });
    if (bootstrap.mode !== 'shared') throw new Error('Expected shared config');

    let selectedChannel = 'ch-1';
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    let hold = false;
    const homeSnapshot = (): SlackHomeSnapshot => ({
      linked: true,
      accountLabel: 'Alice',
      botToken: 'xoxb-workspace-token',
      nativeSessions: true,
      activeChannelId: selectedChannel,
      agents: [
        {
          channelId: 'ch-1',
          agentId: 'a1',
          name: 'General',
          linked: true,
          selected: selectedChannel === 'ch-1',
          isDefault: true,
        },
        {
          channelId: 'ch-2',
          agentId: 'a2',
          name: 'Research',
          linked: true,
          selected: selectedChannel === 'ch-2',
        },
      ],
      recentThreads: [],
      suggestedPrompts: [{ title: 'Ask research', message: 'Ask research' }],
    });

    const switchCalls: Array<Record<string, unknown>> = [];
    const slackCalls: Array<{
      url: string;
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];
    const parseBody = (raw: BodyInit | null | undefined): Record<string, unknown> => {
      if (!raw) return {};
      const text = String(raw);
      if (text.startsWith('{')) return JSON.parse(text) as Record<string, unknown>;
      const params = new URLSearchParams(text);
      const out: Record<string, unknown> = {};
      for (const [key, value] of params) {
        if (value.startsWith('{') || value.startsWith('[')) {
          try {
            out[key] = JSON.parse(value);
            continue;
          } catch {
            // plain string
          }
        }
        out[key] = value;
      }
      return out;
    };
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const body = parseBody(init?.body);
      if (url.hostname === 'slack.com' || url.hostname === 'hooks.slack.com') {
        const headers = new Headers(init?.headers);
        slackCalls.push({
          url: url.toString(),
          auth: headers.get('authorization'),
          body,
        });
        return json({ ok: true });
      }
      if (path.endsWith('/service/workspaces')) return json(settings);
      if (path.endsWith('/app'))
        return json({
          tenantId: body.tenantId,
          appId: body.appId,
          signingSecret: 'test-signature',
        });
      if (path.endsWith('/home')) {
        const snapshot = homeSnapshot();
        if (hold) {
          hold = false;
          started.resolve();
          await release.promise;
        }
        return json(snapshot);
      }
      if (path.endsWith('/agent')) {
        switchCalls.push(body);
        if (body.reset || body.channelId === 'ch-1') {
          selectedChannel = 'ch-1';
          saved.resolve();
        } else if (body.channelId === 'ch-2' || body.query === 'Research') selectedChannel = 'ch-2';
        const snap = homeSnapshot();
        const result: SlackAgentSwitchResult = {
          ok: true,
          cleared: Boolean(body.reset),
          selected: snap.agents.find((a) => a.selected) ?? null,
          agents: snap.agents,
        };
        return json(result);
      }
      throw new Error(`Unexpected path: ${path}`);
    };

    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const app = new SharedGatewayApp(
      bootstrap.config,
      new WorkspaceClient(bootstrap.config, transport),
      settings,
      log,
      slack.channels,
      transport,
    );
    app.ready = true;
    const server = createServer((req, res) => void app.http(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. app_home_opened (tab: home) publishes App Home view
      const homeEvent = JSON.stringify({
        type: 'event_callback',
        event_id: 'ev-home-1',
        team_id: 'T1',
        api_app_id: 'A1',
        event: { type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'home' },
      });
      const r1 = await fetch(`${baseUrl}/slack/events/org.a/A1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sign(homeEvent) },
        body: homeEvent,
      });
      expect(r1.status).toBe(200);
      const publishCalls = () =>
        slackCalls.filter((call) => call.url.endsWith('/api/views.publish'));
      expect(publishCalls()).toHaveLength(1);
      expect(publishCalls()[0]).toMatchObject({
        auth: 'Bearer xoxb-workspace-token',
        body: {
          user_id: 'U1',
          view: expect.objectContaining({ type: 'home' }),
        },
      });

      // 2. app_home_opened (tab: messages) refreshes suggested prompts without threadTs
      const msgTabEvent = JSON.stringify({
        type: 'event_callback',
        event_id: 'ev-home-2',
        team_id: 'T1',
        api_app_id: 'A1',
        event: { type: 'app_home_opened', user: 'U1', channel: 'D1', tab: 'messages' },
      });
      const r2 = await fetch(`${baseUrl}/slack/events/org.a/A1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sign(msgTabEvent) },
        body: msgTabEvent,
      });
      expect(r2.status).toBe(200);
      const promptCalls = slackCalls.filter((call) =>
        call.url.endsWith('/api/assistant.threads.setSuggestedPrompts'),
      );
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0]).toMatchObject({
        auth: 'Bearer xoxb-workspace-token',
        body: {
          channel_id: 'D1',
          prompts: [{ title: 'Ask research', message: 'Ask research' }],
        },
      });
      expect(promptCalls[0].body.thread_ts).toBeUndefined();

      // 3. Signed /agent Research slash command switches agent and returns ephemeral picker
      const slashBody = new URLSearchParams({
        team_id: 'T1',
        api_app_id: 'A1',
        user_id: 'U1',
        channel_id: 'D1',
        command: '/agent',
        text: 'Research',
      }).toString();
      const r3 = await fetch(`${baseUrl}/slack/commands/org.a/A1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sign(slashBody) },
        body: slashBody,
      });
      expect(r3.status).toBe(200);
      const slashJson = (await r3.json()) as { response_type: string; text: string };
      expect(slashJson.response_type).toBe('ephemeral');
      expect(slashJson.text).toContain('Research');
      expect(switchCalls[0]).toMatchObject({ query: 'Research' });

      // 4. Inline selector updates picker in-place via response_url
      const selectPayload = new URLSearchParams({
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: 'T1' },
          api_app_id: 'A1',
          user: { id: 'U1' },
          response_url: 'https://hooks.slack.com/actions/T1/123/abc',
          actions: [
            {
              action_id: HOME_ACTION_IDS.SELECT_INLINE,
              selected_option: { value: 'ch-2' },
            },
          ],
        }),
      }).toString();
      const r4 = await fetch(`${baseUrl}/slack/interactions/org.a/A1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sign(selectPayload) },
        body: selectPayload,
      });
      expect(r4.status).toBe(200);
      const replyCalls = slackCalls.filter(
        (call) => call.url === 'https://hooks.slack.com/actions/T1/123/abc',
      );
      expect(replyCalls).toHaveLength(1);
      expect(replyCalls[0].body).toMatchObject({
        replace_original: true,
        text: expect.stringContaining('Research'),
      });

      // 5. App Home select button switches agent and republishes App Home with active selection
      selectedChannel = 'ch-1';
      const homeClick = new URLSearchParams({
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: 'T1' },
          api_app_id: 'A1',
          user: { id: 'U1' },
          view: { type: 'home', hash: 'h1' },
          actions: [{ action_id: HOME_ACTION_IDS.SELECT_HOME, value: 'ch-2' }],
        }),
      }).toString();
      const r5 = await fetch(`${baseUrl}/slack/interactions/org.a/A1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sign(homeClick) },
        body: homeClick,
      });
      expect(r5.status).toBe(200);
      expect(publishCalls()).toHaveLength(2);
      expect(JSON.stringify(publishCalls()[1].body.view)).toContain('Research (Active)');

      const select = (body: string) =>
        fetch(`${baseUrl}/slack/interactions/org.a/A1`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sign(body) },
          body,
        });
      hold = true;
      const first = select(homeClick);
      await started.promise;
      const second = select(homeClick.replace('ch-2', 'ch-1'));
      await saved.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await Promise.all([first, second]);
      expect(JSON.stringify(publishCalls().at(-1)?.body.view)).toContain(
        'Active DM and Assistant agent: General',
      );
    } finally {
      server.close();
    }
  });
});
