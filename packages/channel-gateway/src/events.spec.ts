import { createHmac } from 'node:crypto';
import { DEFAULT_CHANNEL_GATEWAY_POLICY } from 'librechat-data-provider';
import type { ChannelBundle } from './types';
import {
  eventTimestampUs,
  normalizeEvent,
  parseEnvelope,
  verifySignature,
  parseWebhookRequest,
} from './events';

const bundle: ChannelBundle = {
  delivery: { maxDeliveryParts: 100 },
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
  gateway: { version: 1, ...DEFAULT_CHANNEL_GATEWAY_POLICY, transport: 'webhook' },
};
const envelope = (event: object) => ({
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
const normalize = (event: object) => normalizeEvent(parseEnvelope(envelope(event), bundle), bundle);

describe('authenticated Slack webhook protocol', () => {
  const now = 1_793_000_000_000;
  const signed = (body: Buffer, seconds = now / 1000) => ({
    signature:
      'v0=' +
      createHmac('sha256', bundle.credentials.signingSecret!)
        .update(`v0:${seconds}:`)
        .update(body)
        .digest('hex'),
    timestamp: String(seconds),
    contentType: 'application/json',
  });
  const challenge = Buffer.from(
    JSON.stringify({
      type: 'url_verification',
      challenge: 'verified-challenge',
      token: 'deprecated-token',
    }),
  );
  test('authenticates a setup challenge before exposing only its bounded challenge value', () => {
    expect(parseWebhookRequest(challenge, signed(challenge), bundle, false, now)).toEqual({
      ok: true,
      request: { kind: 'challenge', challenge: 'verified-challenge' },
    });
    expect(parseWebhookRequest(challenge, {}, bundle, false, now)).toEqual({
      ok: false,
      status: 401,
      code: 'invalid_signature',
    });
    expect(
      parseWebhookRequest(
        Buffer.concat([challenge, Buffer.from(' ')]),
        signed(challenge),
        bundle,
        false,
        now,
      ),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      parseWebhookRequest(
        challenge,
        signed(challenge),
        { ...bundle, gateway: { ...bundle.gateway, transport: 'socket_mode' } },
        false,
        now,
      ),
    ).toMatchObject({ ok: false, status: 400 });
  });
  test('uses the server policy freshness window for every payload including challenges', () => {
    const policy = { ...bundle, gateway: { ...bundle.gateway, signatureToleranceSeconds: 60 } };
    expect(
      parseWebhookRequest(challenge, signed(challenge, now / 1000 - 61), policy, false, now),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      parseWebhookRequest(challenge, signed(challenge, now / 1000 - 59), policy, false, now),
    ).toMatchObject({ ok: true });
  });
  test('retains callback app/team binding and enforces the distinct interactive form contract', () => {
    const valid = Buffer.from(JSON.stringify(envelope({})));
    expect(parseWebhookRequest(valid, signed(valid), bundle, false, now)).toMatchObject({
      ok: true,
      request: { kind: 'event' },
    });
    const foreign = Buffer.from(JSON.stringify({ ...envelope({}), api_app_id: 'A2' }));
    expect(parseWebhookRequest(foreign, signed(foreign), bundle, false, now)).toMatchObject({
      ok: false,
      status: 400,
    });
    const form = Buffer.from(
      new URLSearchParams({ payload: JSON.stringify({ type: 'view_submission' }) }).toString(),
    );
    expect(
      parseWebhookRequest(
        form,
        { ...signed(form), contentType: 'application/x-www-form-urlencoded' },
        bundle,
        true,
        now,
      ),
    ).toMatchObject({ ok: true, request: { kind: 'interaction' } });
    expect(parseWebhookRequest(challenge, signed(challenge), bundle, true, now)).toMatchObject({
      ok: false,
      status: 400,
    });
    const duplicate = Buffer.from(form.toString() + '&' + form.toString());
    expect(
      parseWebhookRequest(
        duplicate,
        { ...signed(duplicate), contentType: 'application/x-www-form-urlencoded' },
        bundle,
        true,
        now,
      ),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe('Slack message normalization', () => {
  test('binds actor, admission identity and thread to the exact envelope', () => {
    expect(normalize({ thread_ts: '1792999999.654321' })).toEqual({
      kind: 'message',
      admission: {
        eventId: 'E1',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1792999999.654321',
        externalMessageKey: 'C1:1793000000.123456',
        actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
        input: 'hello',
      },
    });
  });
  test('new mentions use their message as the thread root; DMs require no mention', () => {
    expect(normalize({})).toMatchObject({
      admission: { externalThreadKey: 'C1:1793000000.123456' },
    });
    expect(normalize({ type: 'message', channel_type: 'im', text: 'hello' })).toMatchObject({
      kind: 'message',
      admission: { input: 'hello' },
    });
  });
  test.each(['thread_broadcast', 'me_message'])(
    'reads a direct message a person sent as %s',
    (subtype) => {
      expect(
        normalize({ type: 'message', channel_type: 'im', text: 'hello', subtype }),
      ).toMatchObject({ kind: 'message', admission: { input: 'hello' } });
    },
  );
  test.each([
    { user: undefined },
    { user: 'B1' },
    { bot_id: 'other-bot' },
    { subtype: 'message_changed' },
    { subtype: 'bot_message' },
    { type: 'message', channel_type: 'channel' },
    { channel: undefined },
    { ts: undefined },
  ])('ignores bot, subtype, unrelated or incomplete message %p', (event) =>
    expect(normalize(event)).toBeNull(),
  );
  test('keeps a bare mention, and leaves the mention of the bot out of a direct message', () => {
    expect(normalize({ text: '<@B1> ' })).toMatchObject({ admission: { input: '' } });
    expect(normalize({ type: 'message', channel_type: 'im', text: '<@B1> hello' })).toMatchObject({
      admission: { input: 'hello' },
    });
  });
  describe('a native Stop from a workspace in an organization', () => {
    const stop = (overrides: object = {}, event: object = {}) => ({
      ...envelope({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.1',
        ...event,
      }),
      team_id: 'E1',
      authorizations: [{ enterprise_id: 'E1', team_id: 'T1', user_id: 'B1' }],
      ...overrides,
    });

    test('belongs to the workspace Slack names beside it', () => {
      const parsed = parseEnvelope(stop(), bundle);
      expect(parsed).toEqual(expect.objectContaining({ team_id: 'T1' }));
      expect(parsed).not.toHaveProperty('authorizations');
      expect(normalizeEvent(parsed, bundle)).toMatchObject({
        kind: 'stop',
        actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
        externalThreadKey: 'C1:1792999999.5',
      });
    });

    test.each([
      ['another workspace', { authorizations: [{ enterprise_id: 'E1', team_id: 'T2' }] }, {}],
      ['another organization', { authorizations: [{ enterprise_id: 'E2', team_id: 'T1' }] }, {}],
      ['no workspace', { authorizations: [{ enterprise_id: 'E1', team_id: null }] }, {}],
      ['nothing', { authorizations: undefined }, {}],
      ['this workspace, but was sent for another one', { team_id: 'T2' }, {}],
      ['this workspace, but is for another app', { api_app_id: 'A2' }, {}],
      ['this workspace, but is a message', {}, { type: 'app_mention' }],
    ])('is refused when it names %s', (_name, overrides, event) =>
      expect(() => parseEnvelope(stop(overrides, event), bundle)).toThrow('mismatch'),
    );
  });
  test('extracts bounded Slack-hosted file refs on text and file-only messages and flags external-only files', () => {
    const hosted = [
      {
        id: 'F1',
        name: '../reports/growth.csv',
        mimetype: 'text/csv',
        size: 512,
        mode: 'hosted',
        url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/growth.csv',
      },
      {
        id: 'F2',
        title: 'snippet.py',
        filetype: 'python',
        size: 120,
        mode: 'snippet',
        url_private: 'https://files.slack.com/files-pri/T1-F2/snippet.py',
      },
      {
        id: 'F3',
        name: 'drive.gdoc',
        mode: 'external',
        url_private: 'https://files.slack.com/files-pri/T1-F3/drive.gdoc',
      },
      {
        id: 'F4',
        name: 'evil.png',
        mimetype: 'image/png',
        url_private_download: 'https://evil.example/evil.png',
      },
    ];
    const direct = { type: 'message', channel_type: 'im', subtype: 'file_share', files: hosted };
    const asked = { ...direct, text: 'Which month was best?' };
    expect(normalize(asked)).toMatchObject({
      kind: 'message',
      admission: {
        input: 'Which month was best?',
        unreadableFiles: 2,
        files: [
          {
            externalFileId: 'F1',
            filename: 'growth.csv',
            mediaType: 'text/csv',
            bytes: 512,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F1/download/growth.csv',
            mode: 'hosted',
          },
          {
            externalFileId: 'F2',
            filename: 'snippet.py',
            mediaType: 'text/x-python',
            bytes: 120,
            downloadUrl: 'https://files.slack.com/files-pri/T1-F2/snippet.py',
            mode: 'snippet',
          },
        ],
      },
    });
    expect(normalize({ ...direct, text: '' })).toMatchObject({
      kind: 'message',
      admission: {
        input: '',
        files: expect.arrayContaining([expect.objectContaining({ externalFileId: 'F1' })]),
      },
    });
    // Capped at 4 files with overflowFiles recorded.
    const sixFiles = Array.from({ length: 6 }, (_, i) => ({
      id: `F${i + 1}`,
      name: `img-${i + 1}.png`,
      mimetype: 'image/png',
      size: 100,
      url_private_download: `https://files.slack.com/files-pri/T1-F${i + 1}/img.png`,
    }));
    expect(normalize({ ...direct, text: '', files: sixFiles })).toMatchObject({
      admission: { files: expect.any(Array), overflowFiles: 2 },
    });
    expect(
      (normalize({ ...direct, text: '', files: sixFiles }) as { admission: { files?: unknown[] } })
        .admission.files,
    ).toHaveLength(4);
    // External-only files produce unreadableFiles without admitting bad URLs.
    expect(
      normalize({ ...direct, text: '', files: [{ id: 'F_EXT', mode: 'external' }] }),
    ).toMatchObject({
      unreadableFiles: true,
      admission: { input: '' },
    });
    expect(normalize({ ...asked, files: [] })).not.toHaveProperty('unreadableFiles');
    expect(normalize({ ...direct, channel_type: 'channel' })).toBeNull();
  });
  test.each(['team_id', 'api_app_id'])('rejects another %s before normalization', (field) =>
    expect(() => parseEnvelope({ ...envelope({}), [field]: 'other' }, bundle)).toThrow(),
  );
  test('native Stop carries its actor and occurrence time, not receipt time', () => {
    expect(
      normalize({
        type: 'agent_session_stopped',
        thread_ts: '1792999999.5',
        event_ts: '1793000001.123456',
      }),
    ).toEqual({
      kind: 'stop',
      externalChannelId: 'C1',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      externalThreadKey: 'C1:1792999999.5',
      eventAt: 1793000001123,
    });
  });
  test('native Stop without actor is ignored and without thread/time is rejected', () => {
    expect(normalize({ type: 'agent_session_stopped', user: undefined })).toBeNull();
    expect(() => normalize({ type: 'agent_session_stopped' })).toThrow('Invalid native Stop');
  });
  test('reaction retains exact message handle and microsecond event ordering', () => {
    expect(
      normalize({
        type: 'reaction_removed',
        reaction: 'thumbsup',
        item: { type: 'message', channel: 'C9', ts: '1792999998.2' },
        event_ts: '1793000000.000001',
      }),
    ).toEqual({
      kind: 'reaction',
      reaction: {
        eventId: 'E1',
        eventTimestampUs: 1793000000000001,
        externalMessageKey: 'C9:1792999998.2',
        externalUserId: 'U1',
        reaction: 'thumbsup',
        action: 'removed',
      },
    });
    expect(
      normalize({
        type: 'reaction_added',
        reaction: 'thumbsup',
        item: { type: 'file', file: 'F1' },
        event_ts: '1793000000.1',
      }),
    ).toBeNull();
  });
  test('normalizes assistant thread started and context changed events including Enterprise Grid org team resolution', () => {
    const orgEnvelope = parseEnvelope(
      {
        type: 'event_callback',
        event_id: 'E-assist-1',
        team_id: 'E999',
        api_app_id: 'A1',
        authorizations: [{ enterprise_id: 'E999', team_id: 'T1' }],
        event: {
          type: 'assistant_thread_started',
          event_ts: '1793000001.000500',
          assistant_thread: {
            user_id: 'U1',
            channel_id: 'D1',
            thread_ts: '1793000001.000100',
            context: { channel_id: 'C100', team_id: 'T1', enterprise_id: 'E999' },
          },
        },
      },
      bundle,
    );
    expect(normalizeEvent(orgEnvelope, bundle)).toEqual({
      kind: 'assistant_thread',
      action: 'started',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      externalChannelId: 'D1',
      externalThreadKey: 'D1:1793000001.000100',
      threadTs: '1793000001.000100',
      eventAtUs: 1793000001000500,
      context: { channelId: 'C100', teamId: 'T1' },
    });
    expect(
      normalize({
        type: 'assistant_thread_context_changed',
        event_ts: '1793000002.000100',
        assistant_thread: {
          user_id: 'U1',
          channel_id: 'D1',
          thread_ts: '1793000001.000100',
          context: {},
        },
      }),
    ).toEqual({
      kind: 'assistant_thread',
      action: 'context_changed',
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      externalChannelId: 'D1',
      externalThreadKey: 'D1:1793000001.000100',
      threadTs: '1793000001.000100',
      eventAtUs: 1793000002000100,
    });
    expect(
      normalize({
        type: 'assistant_thread_started',
        assistant_thread: {
          user_id: 'B1',
          channel_id: 'D1',
          thread_ts: '1793000001.000100',
        },
      }),
    ).toBeNull();
  });
});

describe('Slack request authenticity', () => {
  const body = Buffer.from('{"hello":"world"}');
  const timestamp = '1793000000';
  const signature =
    'v0=' +
    createHmac('sha256', 'test-secret').update(`v0:${timestamp}:`).update(body).digest('hex');
  test('verifies exact raw bytes and a fresh timestamp', () =>
    expect(verifySignature(body, signature, timestamp, 'test-secret', 300, 1793000000000)).toBe(
      true,
    ));
  test('rejects altered bytes, secret, expired or future timestamp', () => {
    expect(
      verifySignature(
        Buffer.from('changed'),
        signature,
        timestamp,
        'test-secret',
        300,
        1793000000000,
      ),
    ).toBe(false);
    expect(verifySignature(body, signature, timestamp, 'wrong', 300, 1793000000000)).toBe(false);
    expect(verifySignature(body, signature, timestamp, 'test-secret', 300, 1793000301000)).toBe(
      false,
    );
    expect(verifySignature(body, signature, timestamp, 'test-secret', 300, 1792999699000)).toBe(
      false,
    );
  });
  test.each(['v0=x', 'v1=' + 'a'.repeat(64), '', 'v0=' + 'A'.repeat(64)])(
    'rejects malformed signature %s without timing exception',
    (invalid) =>
      expect(verifySignature(body, invalid, timestamp, 'test-secret', 300, 1793000000000)).toBe(
        false,
      ),
  );
  test.each(['1', '-1.1', '1.1234567', '9999999999.123456', '0.0', 'nan'])(
    'rejects unsafe event timestamp %s',
    (value) => expect(() => eventTimestampUs(value)).toThrow(),
  );
  test('pads microseconds exactly without floating-point rounding', () =>
    expect(eventTimestampUs('1793000000.1')).toBe(1793000000100000));
});
