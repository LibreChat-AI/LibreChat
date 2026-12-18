import { channelConfigSchema, channelGatewayWirePolicySchema } from 'librechat-data-provider';
import type { ChannelRunAdmission } from 'librechat-data-provider';
import {
  SHORTCUT_ASK_ACTION_ID,
  SHORTCUT_ASK_BLOCK_ID,
  SHORTCUT_CALLBACK_IDS,
  SHORTCUT_MODAL_CALLBACK_ID,
  buildAskShortcutModal,
} from './shortcuts';
import { fetchThreadMessages, formatThreadTranscript } from './threadContext';
import { loadConfig, resolveGatewayConfig } from './config';
import { SlackClient, SlackWriteError } from './slack';
import { slackRouteLookup } from './shared/route';
import { ChannelClient } from './client';
import { GatewayApp } from './app';

function makeBundle() {
  return {
    channel: {
      channelId: 'ch-1',
      tenantId: 'org-a',
      agentId: 'agent-1',
      createdBy: 'owner-1',
      type: 'slack' as const,
      status: 'active' as const,
      credentialMode: 'per_user' as const,
      revision: 'rev-1',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT' },
    },
    credentials: { botToken: 'xoxb-test-token', signingSecret: 'secret' },
    agent: { id: 'agent-1', name: 'Helper' },
    gateway: channelGatewayWirePolicySchema.parse({
      ...channelConfigSchema.parse({ transport: 'webhook' }),
      version: 1,
    }),
    delivery: { maxDeliveryParts: 8 },
  };
}

describe('Slack thread context reader (Part 2 seam)', () => {
  it('fetches and bounds thread replies and maps missing_scope and not_in_channel gracefully', async () => {
    const ok = await fetchThreadMessages(
      {
        listThreadReplies: async () => [
          { ts: '1.001', user: 'U1', text: 'First message' },
          { ts: '1.002', bot_id: 'B1', text: 'Second reply' },
          { ts: '1.003', user: 'U2', text: 'Third reply' },
        ],
      },
      'xoxb-tok',
      { channel: 'C1', threadTs: '1.001', limit: 2 },
    );
    expect(ok).toEqual({
      ok: true,
      truncated: true,
      messages: [
        { ts: '1.001', author: 'U1', text: 'First message' },
        { ts: '1.002', author: 'bot:B1', text: 'Second reply' },
      ],
    });
    if (ok.ok) {
      const transcript = formatThreadTranscript(ok.messages, ok.truncated);
      expect(transcript).toContain('<slack_thread_context>');
      expect(transcript).toContain('[U1]: First message');
      expect(transcript).toContain('truncated');
    }

    const missing = await fetchThreadMessages(
      {
        listThreadReplies: async () => {
          throw new SlackWriteError('permanent', 0, '', 'missing_scope');
        },
      },
      'xoxb-tok',
      { channel: 'C1', threadTs: '1.001' },
    );
    expect(missing).toEqual({ ok: false, reason: 'missing_scope' });

    const notIn = await fetchThreadMessages(
      {
        listThreadReplies: async () => {
          throw new SlackWriteError('permanent', 0, '', 'not_in_channel');
        },
      },
      'xoxb-tok',
      { channel: 'C1', threadTs: '1.001' },
    );
    expect(notIn).toEqual({ ok: false, reason: 'not_in_channel' });
  });
});

describe('Slack Ask LibreChat and Summarize thread message shortcuts', () => {
  it('routes message_action and ask modal submissions through shared thread lookup', () => {
    const askLookup = slackRouteLookup(
      {
        kind: 'interaction',
        payload: {
          type: 'message_action',
          callback_id: SHORTCUT_CALLBACK_IDS.ASK,
          team: { id: 'T1' },
          api_app_id: 'A1',
          user: { id: 'U1' },
          channel: { id: 'C1' },
          message: { ts: '1.002', thread_ts: '1.001', text: 'hi' },
        },
      },
      'A1',
    );
    expect(askLookup).toEqual({
      appId: 'A1',
      teamId: 'T1',
      target: {
        kind: 'thread',
        actorId: 'U1',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1.001',
      },
    });

    const modal = buildAskShortcutModal({
      channelId: 'C1',
      messageTs: '1.002',
      threadTs: '1.001',
      messageText: '<!channel> *secret*',
    });
    expect(JSON.stringify(modal)).not.toContain('"type":"mrkdwn"');

    const submitLookup = slackRouteLookup(
      {
        kind: 'interaction',
        payload: {
          type: 'view_submission',
          team: { id: 'T1' },
          api_app_id: 'A1',
          user: { id: 'U1' },
          view: {
            callback_id: SHORTCUT_MODAL_CALLBACK_ID,
            private_metadata: modal.private_metadata,
          },
        },
      },
      'A1',
    );
    expect(submitLookup).toEqual(askLookup);
  });

  it('opens the Ask modal and admits a durable run on modal submission', async () => {
    const bundle = makeBundle();
    const config = resolveGatewayConfig(
      loadConfig({
        CHANNEL_ID: 'ch-1',
        CHANNEL_TENANT_ID: 'org-a',
        CHANNEL_SERVICE_TOKEN: 'test-service-token-32-characters-minimum',
        SLACK_TRANSPORT: 'webhook',
      }),
      bundle.gateway,
    );
    const admitted: ChannelRunAdmission[] = [];
    const client = {
      admit: jest.fn(async (input: ChannelRunAdmission) => {
        admitted.push(input);
        return { runId: 'run-ask-1', duplicate: false };
      }),
    } as unknown as ChannelClient;
    const openView = jest.fn(async () => {});
    const slack = { openView } as unknown as SlackClient;
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const app = new GatewayApp(config, client, slack, log);

    await app.dispatch(
      {
        type: 'message_action',
        callback_id: SHORTCUT_CALLBACK_IDS.ASK,
        team: { id: 'T1' },
        api_app_id: 'A1',
        user: { id: 'U1' },
        channel: { id: 'C1' },
        trigger_id: 'trig-1',
        message: { ts: '1.002', thread_ts: '1.001', text: 'Deploy finished with warning 42' },
      },
      true,
      undefined,
      bundle,
    );
    expect(openView).toHaveBeenCalledWith(
      'xoxb-test-token',
      'trig-1',
      expect.objectContaining({ callback_id: SHORTCUT_MODAL_CALLBACK_ID }),
      expect.anything(),
    );

    const openedModal = (openView.mock.calls[0] as unknown[])[2] as { private_metadata: string };
    const emptyErr = await app.dispatch(
      {
        type: 'view_submission',
        team: { id: 'T1' },
        api_app_id: 'A1',
        user: { id: 'U1' },
        view: {
          id: 'V1',
          callback_id: SHORTCUT_MODAL_CALLBACK_ID,
          private_metadata: openedModal.private_metadata,
          state: {
            values: { [SHORTCUT_ASK_BLOCK_ID]: { [SHORTCUT_ASK_ACTION_ID]: { value: '   ' } } },
          },
        },
      },
      true,
      undefined,
      bundle,
    );
    expect(emptyErr).toEqual({
      response_action: 'errors',
      errors: { [SHORTCUT_ASK_BLOCK_ID]: 'Please enter a question.' },
    });

    await app.dispatch(
      {
        type: 'view_submission',
        team: { id: 'T1' },
        api_app_id: 'A1',
        user: { id: 'U1' },
        view: {
          id: 'V1',
          callback_id: SHORTCUT_MODAL_CALLBACK_ID,
          private_metadata: openedModal.private_metadata,
          state: {
            values: {
              [SHORTCUT_ASK_BLOCK_ID]: {
                [SHORTCUT_ASK_ACTION_ID]: { value: 'What does warning 42 mean?' },
              },
            },
          },
        },
      },
      true,
      undefined,
      bundle,
    );
    expect(admitted).toHaveLength(1);
    expect(admitted[0].externalThreadKey).toBe('C1:1.001');
    expect(admitted[0].input).toContain('What does warning 42 mean?');
    expect(admitted[0].input).toContain('Deploy finished with warning 42');
  });

  it('summarizes fetched thread replies and degrades cleanly to the selected message on missing_scope', async () => {
    const bundle = makeBundle();
    const config = resolveGatewayConfig(
      loadConfig({
        CHANNEL_ID: 'ch-1',
        CHANNEL_TENANT_ID: 'org-a',
        CHANNEL_SERVICE_TOKEN: 'test-service-token-32-characters-minimum',
        SLACK_TRANSPORT: 'webhook',
      }),
      bundle.gateway,
    );
    const admitted: ChannelRunAdmission[] = [];
    const client = {
      admit: jest.fn(async (input: ChannelRunAdmission) => {
        admitted.push(input);
        return { runId: `run-${admitted.length}`, duplicate: false };
      }),
    } as unknown as ChannelClient;
    let failHistory = false;
    const slack = {
      listThreadReplies: jest.fn(async () => {
        if (failHistory) throw new SlackWriteError('permanent', 0, '', 'missing_scope');
        return [
          { ts: '1.001', user: 'U1', text: 'Should we ship Friday?' },
          { ts: '1.002', user: 'U2', text: 'Yes, after QA signs off.' },
        ];
      }),
      ephemeral: jest.fn(async () => {}),
    } as unknown as SlackClient;
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const app = new GatewayApp(config, client, slack, log);

    await app.dispatch(
      {
        type: 'message_action',
        callback_id: SHORTCUT_CALLBACK_IDS.SUMMARIZE,
        action_ts: '2.001',
        team: { id: 'T1' },
        api_app_id: 'A1',
        user: { id: 'U1' },
        channel: { id: 'C1' },
        message: { ts: '1.002', thread_ts: '1.001', text: 'Yes, after QA signs off.' },
      },
      true,
      undefined,
      bundle,
    );
    expect(admitted[0].input).toContain('Should we ship Friday?');
    expect(admitted[0].input).toContain('Yes, after QA signs off.');

    failHistory = true;
    await app.dispatch(
      {
        type: 'message_action',
        callback_id: SHORTCUT_CALLBACK_IDS.SUMMARIZE,
        action_ts: '2.002',
        team: { id: 'T1' },
        api_app_id: 'A1',
        user: { id: 'U1' },
        channel: { id: 'C1' },
        message: { ts: '1.002', thread_ts: '1.001', text: 'Fallback message text' },
      },
      true,
      undefined,
      bundle,
    );
    expect(admitted[1].input).toContain('Fallback message text');
    expect(admitted[1].input).toContain('channel history scopes are not enabled');
  });
});
