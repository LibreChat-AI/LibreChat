import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../packages/api/package.json', import.meta.url));
const express = require('express');
const mongoose = require('mongoose');
const { discordChannelConfigSchema } = require('librechat-data-provider');
const {
  createDiscordIngressRuntime,
  normalizeDiscordInteraction,
  createDiscordExecutionRuntime,
  createDiscordDeploymentKeys,
  encryptCredential,
} = require('@librechat/api');
const {
  cleanMongoUri,
  createModels,
  createMethods,
  tenantStorage,
  createDiscordApplicationStorage,
  createDiscordApplicationLookup,
  createDiscordAdmissionLookup,
  createDiscordAckMarker,
  createDiscordInboxStorage,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordEffectStorage,
  createDiscordWebhookPause,
} = require('@librechat/data-schemas');

const mongoUri = process.env.MONGO_URI;
const publicKey = process.env.TEST_PUBLIC_KEY_HEX;
const applicationId = process.env.TEST_APPLICATION_ID ?? '123';
if (!mongoUri || !publicKey) {
  throw new Error('MONGO_URI and TEST_PUBLIC_KEY_HEX are required');
}

const db = new mongoose.Mongoose();
db.set('strictQuery', true);
await db.connect(cleanMongoUri(mongoUri), { autoIndex: false });
createModels(db);
const methods = createMethods(db);
const applications = createDiscordApplicationStorage(db);
const ownerId = new mongoose.Types.ObjectId();
await db.models.User.collection.insertOne({
  _id: ownerId,
  name: 'Compose fixture',
  email: 'compose@example.test',
  role: 'ADMIN',
});
await tenantStorage.run({}, async () => {
  const saved = await applications.configure({
    applicationId,
    actorId: String(ownerId),
    operationId: randomUUID(),
    claimTtlMs: 60000,
    credentials: {
      name: 'Discord Compose fixture',
      botUserId: '55',
      publicKey,
      encryptedBotToken: await encryptCredential('fixture-bot-token'),
      encryptedClientSecret: await encryptCredential('fixture-client-secret'),
    },
  });
  if (!saved.ok) {
    throw new Error(`Failed to seed Discord application: ${saved.code}`);
  }
});

const discordSettings = discordChannelConfigSchema.parse({ enabled: true });
const readSettings = async () => discordSettings;
const common = {
  admission: createDiscordAdmissionLookup(db),
  security: createDiscordApplicationLookup(db),
  serviceToken: () => process.env.DISCORD_SERVICE_TOKEN,
  slackToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  credentialKey: () => process.env.CREDS_KEY,
  keys: createDiscordDeploymentKeys(process.env),
};
const logger = { info: () => {}, warn: () => {} };
const ingress = createDiscordIngressRuntime({
  ...common,
  channels: { normalize: normalizeDiscordInteraction },
  logger,
  readSettings,
  markFlushed: createDiscordAckMarker(db),
  inbox: createDiscordInboxStorage.bind(null, db),
});
const work = createDiscordExecutionRuntime({
  ...common,
  readAppConfig: async () => ({
    endpoints: { agents: { channels: { enabled: true, discord: discordSettings } } },
  }),
  effects: createDiscordEffectStorage.bind(null, db),
  consent: createDiscordConsentStorage(db),
  bindings: createDiscordBindingStorage(db),
  pause: createDiscordWebhookPause(db),
  access: methods,
  findUser: methods.findUser,
  fetch: async () => {
    throw new Error('Unexpected external Discord request');
  },
  webBase: 'http://localhost:3080',
  logger,
});

const app = express();
app.use(express.json());
app.get('/readyz', (_req, res) => res.json({ ok: true }));
app.get('/api/channels/discord/control/bootstrap', ingress.bootstrap);
app.post('/api/channels/discord/control/:applicationId/interaction', ingress.interaction);
app.post('/api/channels/discord/control/:applicationId/ack/:eventId', ingress.flushed);
app.post('/api/channels/discord/control/work', work);

const server = app.listen(Number(process.env.PORT ?? 3080), process.env.HOST ?? '0.0.0.0');
const shutdown = () => {
  server.close(() => {
    void db.disconnect().finally(() => process.exit(0));
  });
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
