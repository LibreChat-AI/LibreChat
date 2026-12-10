import express from 'express';
import request from 'supertest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordAdmission, DiscordInteraction } from './control';
import type { DiscordIngressDecision } from './telemetry';
import { normalizeDiscordInteraction } from './normalize';
import { createDiscordControl } from './control';

const service = 'd'.repeat(40);
const slack = 's'.repeat(40);
const app = '123';
const id = '1300000000000000000';
const trace = '0af7651916cd43dd8448eb211c80319c';
const key = generateKeyPairSync('ed25519');
const publicKey = key.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('hex');
const security = { publicKey, revision: 'r', generation: 'g' };
const policy = { ...discordChannelConfigSchema.parse({}).ingress, maxBodyBytes: 1024 };
const link = { id: '431', name: 'link', type: 1 };
const command = (data: object, extra: object = {}) => ({
  application_id: app,
  type: 2,
  id,
  guild_id: '456',
  channel_id: '678',
  token: 'synthetic-token',
  member: { user: { id: '765' } },
  data,
  ...extra,
});
const envelope = (value: object | string, timestamp = String(Math.floor(Date.now() / 1000))) => {
  const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  const signature = sign(null, Buffer.concat([Buffer.from(timestamp), bytes]), key.privateKey);
  return { body: bytes.toString('base64'), timestamp, signature: signature.toString('hex') };
};

type Case = {
  name: string;
  body: object;
  status: number;
  reason: DiscordIngressDecision['reason'];
  token?: string;
  enabled?: boolean;
  known?: boolean;
  admission?: DiscordAdmission | 'throw';
  decision?: Partial<DiscordIngressDecision>;
};
const refused = { path: 'refused', command: 'unknown', outcome: 'refused' } as const;
const durable = {
  path: 'durable',
  command: 'link',
  outcome: 'refused',
  correlationId: id,
} as const;
const cases: Case[] = [
  { name: 'service token', body: {}, token: slack, status: 401, reason: 'unauthorized_gateway' },
  { name: 'disabled', body: {}, enabled: false, status: 404, reason: 'disabled' },
  { name: 'envelope', body: {}, status: 401, reason: 'malformed_request' },
  {
    name: 'size',
    body: envelope(JSON.stringify({ pad: 'x'.repeat(1016) })),
    status: 413,
    reason: 'body_too_large',
  },
  {
    name: 'skew',
    body: envelope(command(link), '123'),
    status: 401,
    reason: 'timestamp_skew',
  },
  {
    name: 'unknown app',
    body: envelope(command(link)),
    known: false,
    status: 401,
    reason: 'unknown_application',
  },
  {
    name: 'signature',
    body: { ...envelope(command(link)), signature: '00'.repeat(64) },
    status: 401,
    reason: 'bad_signature',
  },
  { name: 'json', body: envelope('not json'), status: 400, reason: 'malformed_json' },
  { name: 'shape', body: envelope('{}'), status: 400, reason: 'malformed_request' },
  {
    name: 'application',
    body: envelope({ application_id: '999', type: 1 }),
    status: 400,
    reason: 'application_mismatch',
  },
  {
    name: 'ping',
    body: envelope({ application_id: app, type: 1 }),
    status: 200,
    reason: 'ok',
    decision: { path: 'ping', command: 'ping', outcome: 'accepted' },
  },
  {
    name: 'direct message',
    body: envelope(command(link, { guild_id: undefined })),
    status: 400,
    reason: 'unsupported_interaction',
  },
  {
    name: 'user command',
    body: envelope(command({ ...link, type: 2 })),
    status: 400,
    reason: 'unsupported_interaction',
    decision: { correlationId: id },
  },
  {
    name: 'ask options',
    body: envelope(command({ id: '433', name: 'ask', type: 1 })),
    status: 400,
    reason: 'invalid_options',
    decision: { command: 'ask', correlationId: id },
  },
  {
    name: 'accepted',
    body: envelope(command(link)),
    admission: 'accepted',
    status: 200,
    reason: 'ok',
    decision: { ...durable, outcome: 'accepted' },
  },
  {
    name: 'duplicate',
    body: envelope(command(link)),
    admission: 'duplicate',
    status: 200,
    reason: 'ok',
    decision: { ...durable, outcome: 'duplicate' },
  },
  ...(['capacity', 'conflict', 'unavailable'] as const).map((state, index) => ({
    name: state,
    body: envelope(command(link)),
    admission: state,
    status: [429, 409, 503][index],
    reason: state,
    decision: durable,
  })),
  {
    name: 'storage error',
    body: envelope(command(link)),
    admission: 'throw',
    status: 503,
    reason: 'error',
    decision: durable,
  },
];

describe('Discord interaction decisions', () => {
  const serve = (row: Case, observe?: (decision: DiscordIngressDecision) => void) => {
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => (row.enabled === false ? null : policy),
      security: async () => (row.known === false ? null : security),
      submit: async () => {
        if (row.admission === 'throw') throw new Error('storage offline');
        return row.admission ?? 'conflict';
      },
      flushed: async () => undefined,
      observe,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    return request(server)
      .post('/control/' + app + '/interaction')
      .set('Authorization', 'Bearer ' + (row.token ?? service))
      .set('traceparent', `00-${trace}-b7ad6b7169203331-01`)
      .send(row.body);
  };

  it.each(cases.map((row) => [row.name, row] as const))(
    '%s emits one decision and leaves the response unchanged',
    async (_name, row) => {
      const observe = jest.fn<void, [DiscordIngressDecision]>();
      const [observed, plain] = await Promise.all([serve(row, observe), serve(row)]);
      expect(observed.status).toBe(row.status);
      expect(observed.text).toBe(plain.text);
      expect(observed.headers['x-discord-admission']).toBe(plain.headers['x-discord-admission']);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(observe.mock.calls[0][0]).toEqual({
        ...refused,
        applicationId: app,
        reason: row.reason,
        httpStatus: row.status,
        latencyMs: expect.any(Number),
        traceId: trace,
        ...row.decision,
      });
    },
  );

  it('omits a malformed trace context and survives a failing observer', async () => {
    const observe = jest.fn<void, [DiscordIngressDecision]>(() => {
      throw new Error('sink offline');
    });
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: async () => security,
      submit: async () => 'accepted',
      flushed: async () => undefined,
      observe,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    await request(server)
      .post('/control/' + app + '/interaction')
      .set('Authorization', 'Bearer ' + service)
      .set('traceparent', `00-${trace.toUpperCase()}-b7ad6b7169203331-01`)
      .send(envelope(command(link)))
      .expect(200, { type: 5, data: { flags: 64 } });
    expect(observe.mock.calls[0][0].traceId).toBeUndefined();
  });
});

describe('Discord normalization', () => {
  it('normalizes only verified payloads and never hands the normalizer the reply token', async () => {
    const normalize = jest.fn(normalizeDiscordInteraction);
    const submit = jest.fn<Promise<DiscordAdmission>, [DiscordInteraction, ...unknown[]]>(
      async () => 'accepted',
    );
    const control = createDiscordControl({
      channels: { normalize },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: async () => security,
      submit,
      flushed: async () => undefined,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    const post = (body: object, token = service) =>
      request(server)
        .post('/control/' + app + '/interaction')
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    const forged = { ...envelope(command(link)), signature: 'a'.repeat(128) };
    await post(forged).expect(401);
    await post(envelope(command(link)), slack).expect(401);
    await post(envelope({ ...command(link), application_id: '999' })).expect(400);
    expect(normalize).not.toHaveBeenCalled();
    await post(envelope(command(link))).expect(200);
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(normalize.mock.calls[0][0]).not.toHaveProperty('token');
    expect(submit.mock.calls[0][0]).toMatchObject({ command: 'link', token: 'synthetic-token' });
  });
});

describe('Discord interaction capture', () => {
  const capture = async (body: object) => {
    const submit = jest.fn<Promise<DiscordAdmission>, [DiscordInteraction, ...unknown[]]>(
      async () => 'accepted',
    );
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: async () => security,
      submit,
      flushed: async () => undefined,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    await request(server)
      .post('/control/' + app + '/interaction')
      .set('Authorization', 'Bearer ' + service)
      .send(envelope(body))
      .expect(200, { type: 5, data: { flags: 64 } });
    return submit.mock.calls[0][0];
  };

  it('keeps the Discord handle only when it has the documented username shape', async () => {
    const member = (username?: string) => ({ member: { user: { id: '765', username } } });
    expect((await capture(command(link, member('sam_01.x')))).actorHandle).toBe('sam_01.x');
    for (const username of [undefined, 'Sam', 'sam smith', 's'.repeat(33), 'x', '@everyone'])
      expect(await capture(command(link, member(username)))).not.toHaveProperty('actorHandle');
  });

  it('still admits the removed confirm button as an inert confirm command', async () => {
    const event = await capture({
      ...command({ component_type: 2, custom_id: 'b'.repeat(43) }),
      type: 3,
    });
    expect(event).toMatchObject({ command: 'confirm', reference: 'b'.repeat(43) });
  });
});
