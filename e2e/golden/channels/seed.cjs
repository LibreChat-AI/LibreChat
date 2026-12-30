/** Writes a Discord application, its server and channel, and a linked person, as the admin pages do. */
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const local = createRequire(require.resolve('../../../packages/data-schemas/package.json'));
const mongoose = local('mongoose');
const schemas = require('@librechat/data-schemas');
const { createDiscordDeploymentKeys } = require('@librechat/api');

const { applicationId, guildId, channelId, member, commands, publicKey, owner, agent } = JSON.parse(
  process.argv[2],
);
async function seed() {
  schemas.createModels(mongoose);
  const revision = randomUUID();
  const keys = createDiscordDeploymentKeys(process.env);
  const seal = () => keys.seal('cred', randomUUID(), JSON.stringify(['', applicationId, revision]));
  const applications = schemas.createDiscordApplicationStorage(mongoose);
  const guilds = schemas.createDiscordGuildStorage(mongoose);
  const check = (result, what) => {
    if (!result.ok) throw new Error(`${what}: ${JSON.stringify(result)}`);
  };
  check(
    await applications.configure({
      actorId: owner,
      applicationId,
      operationId: revision,
      claimTtlMs: 60_000,
      credentials: {
        name: 'Golden',
        publicKey,
        botUserId: '77',
        encryptedBotToken: seal(),
        encryptedClientSecret: seal(),
      },
    }),
    'application',
  );
  const generation = randomUUID();
  await applications.saveRegistration({
    applicationId,
    value: {
      generation,
      token: randomUUID(),
      revision,
      version: 2,
      status: { state: 'registered' },
      intents: {},
      owned: Object.fromEntries(
        Object.entries(commands).map(([name, id]) => [name, { id, definition: 'golden' }]),
      ),
    },
  });
  check(
    await guilds.connect({
      actorId: owner,
      applicationId,
      applicationRevision: revision,
      guildId,
      name: 'Golden',
      operationId: randomUUID(),
      claimTtlMs: 60_000,
    }),
    'server',
  );
  const guild = await guilds.read(applicationId, guildId);
  check(
    await schemas.createDiscordBindingStorage(mongoose).assign({
      actorId: owner,
      applicationId,
      guildId,
      installationId: guild.installationId,
      externalChannelId: channelId,
      agentId: agent,
      operationId: randomUUID(),
      installationRevision: guild.revision,
      applicationRevision: revision,
      channelName: 'golden',
    }),
    'channel',
  );
  const { db } = mongoose.connection;
  const bound = await db
    .collection('discordbindings')
    .findOne({ applicationId, externalChannelId: channelId });
  await db.collection('discordconsents').insertOne({
    applicationId,
    installationId: guild.installationId,
    installationOwner: owner,
    applicationOwner: owner,
    guildId,
    channelId,
    actorId: member,
    bindingRevision: bound.revision,
    registrationGeneration: generation,
    linkId: randomUUID(),
    revision: randomUUID(),
    state: 'active',
    userId: owner,
    ticketHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
    issuedBy: '78',
    expiresAt: new Date(Date.now() + 86_400_000),
  });
}
mongoose
  .connect(process.env.MONGO_URI, { autoIndex: false })
  .then(() => schemas.tenantStorage.run({}, seed))
  .then(() => mongoose.disconnect())
  /** The API package keeps connections open that nothing here uses. */
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
