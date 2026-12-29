import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

const require = createRequire(new URL('../../packages/data-schemas/package.json', import.meta.url));
const mongoose = require('mongoose');
const {
  createMethods,
  cleanMongoUri,
  createModels,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordBindingStorage,
  tenantStorage,
} = require('@librechat/data-schemas');
const {
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} = require('librechat-data-provider');
const { createDiscordDeploymentKeys } = require('@librechat/api');
const { values } = parseArgs({
  options: {
    output: { type: 'string' },
  },
});
if (!values.output || !process.env.MONGO_URI) {
  throw new Error('Provide --output and set MONGO_URI for the test deployment');
}
function id() {
  return String(8000000000000000000n + BigInt(randomBytes(6).readUIntBE(0, 6)));
}
async function seed(db) {
  const links = db.collection('discordconsents');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const applicationId = id(),
    guildId = id(),
    channelId = id(),
    linkedActor = id();
  const commands = { status: id(), link: id(), ask: id() };
  const tenantId = 'discord-benchmark-' + randomUUID();
  const user = new mongoose.Types.ObjectId();
  const actorId = user.toString();
  const revision = randomUUID();
  const fixture = {
    applicationId,
    guildId,
    channelId,
    linkedActor,
    unlinkedActor: id(),
    commands,
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
  await writeFile(values.output, JSON.stringify(fixture), { mode: 0o600, flag: 'wx' });
  await tenantStorage.run({ tenantId }, async () => {
    createModels(mongoose);
    // Each run owns a new tenant, account, agent and grant.
    await mongoose.models.User.create({
      _id: user,
      tenantId,
      name: 'Discord benchmark',
      email: actorId + '@example.invalid',
      provider: 'local',
    });
    const agent = await createMethods(mongoose).createAgent({
      id: 'agent_' + randomUUID(),
      author: user,
      name: 'Discord benchmark',
      provider: 'openai',
      model: 'gpt-4o',
      tenantId,
    });
    await mongoose.models.AclEntry.create({
      tenantId,
      principalType: PrincipalType.USER,
      principalId: user,
      principalModel: PrincipalModel.USER,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      permBits: PermissionBits.VIEW,
      grantedBy: user,
    });
    const applications = createDiscordApplicationStorage(mongoose);
    const guilds = createDiscordGuildStorage(mongoose);
    const keys = createDiscordDeploymentKeys(process.env);
    const seal = () =>
      keys.seal('cred', randomUUID(), JSON.stringify([tenantId ?? '', applicationId, revision]));
    const app = await applications.configure({
      actorId,
      applicationId,
      operationId: revision,
      claimTtlMs: 60_000,
      credentials: {
        name: 'Stage 2 test application',
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
        botUserId: id(),
        encryptedBotToken: seal(),
        encryptedClientSecret: seal(),
      },
    });
    if (!app.ok) throw new Error('Test application creation failed');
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
          Object.entries(commands).map(([name, id]) => [name, { id, definition: 'fixture' }]),
        ),
      },
    });
    const installation = await guilds.connect({
      actorId,
      applicationId,
      applicationRevision: revision,
      guildId,
      name: 'Stage 2 test guild',
      operationId: randomUUID(),
      claimTtlMs: 60_000,
    });
    if (!installation.ok) throw new Error('Test installation failed');
    const guild = await guilds.read(applicationId, guildId);
    const binding = await createDiscordBindingStorage(mongoose).assign({
      actorId,
      applicationId,
      guildId,
      installationId: guild.installationId,
      externalChannelId: channelId,
      agentId: agent.id,
      operationId: randomUUID(),
      installationRevision: guild.revision,
      applicationRevision: revision,
      channelName: 'Stage 2 load test',
    });
    if (!binding.ok) throw new Error('Test binding failed');
    const bound = await db
      .collection('discordbindings')
      .findOne({ applicationId, externalChannelId: channelId }, { projection: { revision: 1 } });
    await links.insertOne({
      tenantId,
      applicationId,
      installationId: guild.installationId,
      installationOwner: actorId,
      applicationOwner: actorId,
      guildId,
      channelId,
      actorId: linkedActor,
      bindingRevision: bound.revision,
      registrationGeneration: generation,
      linkId: randomUUID(),
      revision: randomUUID(),
      state: 'active',
      userId: actorId,
      ticketHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
      issuedBy: id(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  });
}
try {
  await mongoose.connect(cleanMongoUri(process.env.MONGO_URI), { autoIndex: false });
  await seed(mongoose.connection.db);
  console.log('Created the synthetic Discord latency fixture.');
} finally {
  await mongoose.disconnect();
}
