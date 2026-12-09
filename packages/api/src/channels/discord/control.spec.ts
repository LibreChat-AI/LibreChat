import express from 'express';
import request from 'supertest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordAdmission, DiscordInteraction } from './control';
import { normalizeDiscordInteraction } from './normalize';
import { createDiscordControl } from './control';

const service = 'd'.repeat(40);
const slack = 's'.repeat(40);
const app = '123';
const key = generateKeyPairSync('ed25519');
const publicKey = key.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('hex');
const security = { publicKey, revision: 'r', generation: 'g' };
const policy = { ...discordChannelConfigSchema.parse({}).ingress, maxBodyBytes: 1024 };
const command = (extra: object = {}) => ({
  application_id: app,
  type: 2,
  id: '1300000000000000000',
  guild_id: '456',
  channel_id: '678',
  token: 'synthetic-token',
  member: { user: { id: '765' } },
  data: { id: '431', name: 'link', type: 1 },
  ...extra,
});
const envelope = (value: object) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const bytes = Buffer.from(JSON.stringify(value));
  const signature = sign(null, Buffer.concat([Buffer.from(timestamp), bytes]), key.privateKey);
  return { body: bytes.toString('base64'), timestamp, signature: signature.toString('hex') };
};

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
    await post({ ...envelope(command()), signature: 'a'.repeat(128) }).expect(401);
    await post(envelope(command()), slack).expect(401);
    await post(envelope(command({ application_id: '999' }))).expect(400);
    expect(normalize).not.toHaveBeenCalled();
    await post(envelope(command())).expect(200, { type: 5, data: { flags: 64 } });
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(normalize.mock.calls[0][0]).not.toHaveProperty('token');
    expect(submit.mock.calls[0][0]).toMatchObject({ command: 'link', token: 'synthetic-token' });
  });
});
