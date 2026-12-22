import express from 'express';
import request from 'supertest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordAdmission, DiscordInteraction } from './control';
import type { DiscordIngressDecision } from './telemetry';
import { createDiscordKeyring, DiscordKeyError } from './keys';
import { normalizeDiscordInteraction } from './normalize';
import { createDiscordComponents } from './component';
import { createDiscordControl } from './control';
import copy from './locales/en.json';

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

  it('answers concurrent and repeated unknown applications with one storage read', async () => {
    const lookup = jest.fn(
      () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
    );
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: lookup,
      submit: async () => 'accepted',
      flushed: async () => undefined,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    const deliver = () =>
      request(server)
        .post('/control/' + app + '/interaction')
        .set('Authorization', 'Bearer ' + service)
        .send(envelope(command(link)));
    // Concurrent deliveries share one read, and later ones answer from memory.
    const burst = await Promise.all([deliver(), deliver(), deliver()]);
    expect(burst.map((res) => res.status)).toEqual([401, 401, 401]);
    expect((await deliver()).status).toBe(401);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('logs the class and code of a failure it answers with 503, never its message', async () => {
    const logError = jest.fn();
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: async () => {
        throw new DiscordKeyError('key_unavailable');
      },
      submit: async () => 'accepted',
      flushed: async () => undefined,
      logError,
    });
    const server = express();
    server.post('/control/:applicationId/events/:eventId/flushed', control.flushed);
    await request(server)
      .post('/control/' + app + '/events/' + id + '/flushed')
      .set('Authorization', 'Bearer ' + service)
      .expect(503);
    expect(logError).toHaveBeenCalledWith({
      type: 'Error',
      name: 'DiscordKeyError',
      code: 'key_unavailable',
    });
  });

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

  it('refuses the removed confirm button when no code button handler is wired', async () => {
    const submit = jest.fn<Promise<DiscordAdmission>, [DiscordInteraction, ...unknown[]]>();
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
      .send(envelope({ ...command({ component_type: 2, custom_id: 'b'.repeat(43) }), type: 3 }))
      .expect(400);
    expect(submit).not.toHaveBeenCalled();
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

describe('Discord linking code interactions', () => {
  const at = Date.now();
  const scope = { applicationId: app, guildId: '456', channelId: '678', actorId: '765' };
  const components = createDiscordComponents(
    createDiscordKeyring({ current: () => 'a1'.repeat(32) }),
  );
  const serve = (body: object) => {
    const submit = jest.fn<Promise<DiscordAdmission>, [DiscordInteraction, ...unknown[]]>(
      async () => 'accepted',
    );
    const observe = jest.fn<void, [DiscordIngressDecision]>();
    const control = createDiscordControl({
      channels: { normalize: normalizeDiscordInteraction },
      serviceToken: () => service,
      slackToken: () => slack,
      policy: async () => policy,
      security: async () => security,
      submit,
      flushed: async () => undefined,
      now: () => at,
      component: async (value, member, now) => components.open(value, member, now),
      observe,
    });
    const server = express();
    server.use(express.json());
    server.post('/control/:applicationId/interaction', control.interaction);
    const response = request(server)
      .post('/control/' + app + '/interaction')
      .set('Authorization', 'Bearer ' + service)
      .send(envelope(body, String(Math.floor(at / 1000))));
    return { response, submit, observe };
  };
  const button = (customId: string, extra: object = {}) => ({
    ...command({ component_type: 2, custom_id: customId }),
    type: 3,
    ...extra,
  });
  const modal = (fields: object[], customId = components.sign('pinm', scope, at + 60000)) => ({
    ...command({ custom_id: customId, components: [{ type: 1, components: fields }] }),
    type: 5,
  });

  it('answers the code button with the modal at once, without the durable inbox', async () => {
    const { response, submit, observe } = serve(button(components.sign('pin', scope, at + 60000)));
    const { body, status, headers } = await response;
    expect(status).toBe(200);
    expect(body).toMatchObject({
      type: 9,
      data: { custom_id: expect.stringMatching(/^lc1:pinm:/) },
    });
    expect(components.verify(body.data.custom_id, scope, at)?.kind).toBe('pinm');
    expect(headers['x-discord-admission']).toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0][0]).toMatchObject({
      path: 'fast',
      command: 'confirm',
      outcome: 'accepted',
      reason: 'ok',
      httpStatus: 200,
    });
  });

  it.each([
    [
      'another member',
      button(components.sign('pin', scope, at + 60000), { member: { user: { id: '766' } } }),
    ],
    ['an expired button', button(components.sign('pin', scope, at - 1000))],
    ['the removed confirm button', button('b'.repeat(43))],
    ['a modal id used as a button', button(components.sign('pinm', scope, at + 60000))],
  ])('red team: answers %s with the private expired notice', async (_name, body) => {
    const { response, submit } = serve(body);
    const { body: reply } = await response.expect(200);
    expect(reply).toEqual({
      type: 4,
      data: { content: copy.expired, flags: 64, allowed_mentions: { parse: [] } },
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('admits the modal submit as a deferred private confirm with the reference and code', async () => {
    const reference = components.sign('pinm', scope, at + 60000);
    const { response, submit, observe } = serve(
      modal([{ type: 4, custom_id: 'pin', value: 'abc234' }], reference),
    );
    await response.expect(200, { type: 5, data: { flags: 64 } });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toMatchObject({
      command: 'confirm',
      reference,
      pin: 'abc234',
      actorId: '765',
    });
    expect(observe.mock.calls[0][0]).toMatchObject({ path: 'durable', command: 'confirm' });
  });

  it.each([
    ['no field', modal([])],
    ['another field', modal([{ type: 4, custom_id: 'code', value: 'ABC234' }])],
    [
      'two fields',
      modal([
        { type: 4, custom_id: 'pin', value: 'ABC234' },
        { type: 4, custom_id: 'pin', value: 'ABC235' },
      ]),
    ],
    ['an oversized code', modal([{ type: 4, custom_id: 'pin', value: 'A'.repeat(65) }])],
    ['an oversized id', modal([{ type: 4, custom_id: 'pin', value: 'ABC234' }], 'x'.repeat(101))],
    [
      'two rows',
      {
        ...command({
          custom_id: 'lc1:pinm:x:' + 'a'.repeat(43),
          components: [
            { type: 1, components: [{ type: 4, custom_id: 'pin', value: 'ABC234' }] },
            { type: 1, components: [{ type: 4, custom_id: 'pin', value: 'ABC234' }] },
          ],
        }),
        type: 5,
      },
    ],
  ])('refuses a modal submit with %s', async (_name, body) => {
    const { response, submit } = serve(body);
    await response.expect(400);
    expect(submit).not.toHaveBeenCalled();
  });
});
