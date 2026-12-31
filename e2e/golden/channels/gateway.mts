import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Harness } from '../harness.mts';
import type { Json } from '../json.mts';
import { CHANNEL_TOKEN, freePort } from '../server.mts';
import { connectSlack } from '../slack.mts';
import { isRecord, text } from '../json.mts';

const PROGRAM = path.join(import.meta.dirname, '../../../packages/channel-gateway/dist/main.cjs');
const SIGNING = 'golden-signing-secret';
const TOKEN = 'xoxb-golden';

/** What the gateway asked Slack to do. */
interface Sent {
  method: string;
  body: Json;
}

/** As the app stores a secret. */
function seal(key: string, value: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', Buffer.from(key, 'hex'), iv);
  return `v3:${iv.toString('hex')}:${cipher.update(value, 'utf8', 'hex')}${cipher.final('hex')}`;
}

/** Every object below a value, itself included. */
function* objects(value: unknown): Generator<Json> {
  if (value == null || typeof value !== 'object') return;
  if (!Array.isArray(value)) yield value as Json;
  for (const one of Object.values(value)) yield* objects(one);
}

/**
 * The real gateway program between the app and a stand-in for Slack. It takes signed messages and
 * clicks as Slack sends them. Needs `slack: 'webhook'` and the built gateway.
 */
export async function startGateway(harness: Harness, agent: string, person?: string) {
  const key = harness.server.env.CREDS_KEY ?? '';
  const { channelId, actor } = await connectSlack(
    harness,
    agent,
    { encryptedBotToken: seal(key, TOKEN), encryptedSigningSecret: seal(key, SIGNING) },
    person,
  );

  const sent: Sent[] = [];
  const slack = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const method = (request.url ?? '').split('/').at(-1) ?? '';
      const form = Object.fromEntries(new URLSearchParams(raw));
      for (const key of ['blocks', 'view'])
        if (form[key]) Object.assign(form, { [key]: JSON.parse(form[key]) });
      sent.push({ method, body: form });
      const ts = `${sent.length}.000001`;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ok: true, ts, message_ts: ts, channel: form.channel }));
    });
  });
  await new Promise<void>((resolve) => slack.listen(0, '127.0.0.1', resolve));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = '';
  const child: ChildProcess = spawn(process.execPath, [PROGRAM], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      LISTEN_HOST: '127.0.0.1',
      LIBRECHAT_INTERNAL_URL: harness.server.origin,
      CHANNEL_SERVICE_TOKEN: CHANNEL_TOKEN,
      CHANNEL_TENANT_ID: '_',
      CHANNEL_ID: channelId,
      SLACK_API_BASE_URL: `http://127.0.0.1:${(slack.address() as AddressInfo).port}/api/`,
    },
  });
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => (log += chunk));

  /** Waits until something is there, and says what the gateway logged when it does not come. */
  const until = async <T,>(what: string, find: () => T | undefined): Promise<T> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`No ${what}:\n${log}\n${JSON.stringify(sent, null, 1)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await until('start', () => (log.includes('channel_gateway_started') ? true : undefined));

  const request = async (kind: string, body: string, type: string, secret = SIGNING) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
    return fetch(`${origin}/slack/${kind}/_/${channelId}`, {
      method: 'POST',
      headers: {
        'Content-Type': type,
        'X-Slack-Signature': `v0=${digest}`,
        'X-Slack-Request-Timestamp': timestamp,
      },
      body,
    });
  };
  const post = async (...sent: Parameters<typeof request>) => (await request(...sent)).status;

  /** Sends a direct message of the person. */
  const say = (ts: string, words: string) =>
    post(
      'events',
      JSON.stringify({
        type: 'event_callback',
        event_id: `Ev${ts.replace('.', '')}`,
        event_time: Math.floor(Date.now() / 1000),
        team_id: actor.teamId,
        api_app_id: actor.appId,
        event: {
          type: 'message',
          channel_type: 'im',
          channel: 'D1',
          user: actor.externalUserId,
          text: words,
          ts,
          event_ts: ts,
        },
      }),
      'application/json',
    );

  /** The button with this name on a message that came after the first `from`. */
  const button = (action: string, from = 0) =>
    until(`button ${action}`, () => {
      for (const { body } of sent.slice(from))
        for (const one of objects(body.blocks))
          if (one.type === 'button' && one.action_id === action) return text(one, 'value');
      return undefined;
    });

  /** Clicks a button, as this person and signed with this secret. */
  const click = (
    action: string,
    value: string,
    { user = actor.externalUserId, secret = SIGNING }: { user?: string; secret?: string } = {},
  ) =>
    post(
      'interactions',
      new URLSearchParams({
        payload: JSON.stringify({
          type: 'block_actions',
          team: { id: actor.teamId },
          api_app_id: actor.appId,
          user: { id: user },
          channel: { id: 'D1' },
          container: { channel_id: 'D1' },
          trigger_id: 'trigger',
          actions: [{ action_id: action, value }],
        }),
      }).toString(),
      'application/x-www-form-urlencoded',
      secret,
    );

  /** The window that was opened or changed after the first `from`. */
  const opened = (from = 0) =>
    until('window', () => {
      const { body } = sent.slice(from).find(({ method }) => method.startsWith('views.')) ?? {};
      return body && isRecord(body.view) ? body.view : undefined;
    });

  /** Presses a button in a window or, without one, sends it, as this person and signed with this secret. */
  const inWindow = async (
    view: Json,
    values: Json,
    { user = actor.externalUserId, secret = SIGNING, button: pressed = '' } = {},
  ) => {
    const { action_id, value } =
      [...objects(view.blocks)].find((one) => one.action_id === pressed) ?? {};
    const response = await request(
      'interactions',
      new URLSearchParams({
        payload: JSON.stringify({
          type: pressed ? 'block_actions' : 'view_submission',
          team: { id: actor.teamId },
          api_app_id: actor.appId,
          user: { id: user },
          ...(pressed && { container: { type: 'view', view_id: 'V1' } }),
          ...(pressed && { actions: [{ action_id, value }] }),
          view: { ...view, id: 'V1', hash: 'h1', state: { values } },
        }),
      }).toString(),
      'application/x-www-form-urlencoded',
      secret,
    );
    const body = await response.text();
    return { status: response.status, body: body.startsWith('{') ? JSON.parse(body) : body };
  };

  /** Waits until these words reached Slack. */
  const said = (words: string) =>
    until(`answer "${words}"`, () => sent.find((one) => JSON.stringify(one).includes(words)));

  const stop = async () => {
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await ended;
    slack.closeAllConnections();
    await new Promise((resolve) => slack.close(resolve));
  };

  return { say, click, button, opened, inWindow, said, sent, stop };
}
