import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Permissions, PermissionTypes, PermissionBits } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createSlackWorkspaceStorage,
  createChannelIdentityStorage,
  tenantStorage,
} from '@librechat/data-schemas';
import type { ChannelIdentityResult } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import { createChannelAuthority, channelExternalIdentity } from './authority';

let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
let workspaces: ReturnType<typeof createSlackWorkspaceStorage>;
let authority: ReturnType<typeof createChannelAuthority>;
let participant: IUser;
let previousPolicy: string | undefined;
let sequence = 0;

const tenantId = 'disconnected-test';
const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U1' };
const scope = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
function value<T>(result: ChannelIdentityResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
const principal = () => ({
  userId: String(participant._id),
  tenantId,
  accountLabel: 'Participant',
});

async function connect() {
  const stateHash = `install-${++sequence}`;
  const userId = String(participant._id);
  await workspaces.startInstall({
    stateHash,
    userId,
    appId: actor.appId,
    clientId: '123.456',
    expiresAt: new Date(Date.now() + 60_000),
  });
  const claim = await workspaces.claimInstall(stateHash, userId, new Date());
  if (!claim) throw new Error('Missing claim');
  const result = await workspaces.completeInstall(
    stateHash,
    claim.callbackId,
    {
      appId: actor.appId,
      teamId: actor.teamId,
      teamName: 'Sandbox',
      botUserId: 'UBOT',
      scopes: [],
      encryptedBotToken: 'ciphertext',
    },
    new Date(),
  );
  if (!result.ok) throw new Error(result.code);
  return result.workspace;
}

async function assign(workspaceId: string) {
  const channelId = `connection-${++sequence}`;
  await db.createAgentChannel({
    channelId,
    tenantId,
    workspaceId,
    agentId: 'agent',
    createdBy: String(participant._id),
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'revision',
  });
  const channel = await db.getAgentChannelMetadata(channelId);
  if (!channel) throw new Error('Missing connection');
  return channel;
}

beforeAll(async () => {
  previousPolicy = process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
  process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'false';
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  workspaces = createSlackWorkspaceStorage(mongoose);
  authority = createChannelAuthority({
    channels: db,
    identityStorage: createChannelIdentityStorage(mongoose),
    findUser: (id) => db.findUser({ _id: id }),
    readSlackProfile: async () => ({ email: 'participant@example.test' }),
    getRole: (name) => db.getRoleByName(name),
    getConfig: async () => ({ enabled: true }),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    getAgentPermissions: async () => PermissionBits.VIEW,
    publicBaseUrl: 'https://example.test',
  });
  await scope(async () => {
    participant = await mongoose.models.User.create({
      email: 'participant@example.test',
      emailVerified: true,
      role: 'USER',
      provider: 'local',
      tenantId,
    });
    await mongoose.models.Role.create({
      name: 'USER',
      permissions: {
        [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
      },
    });
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
  if (previousPolicy == null) delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
  else process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = previousPolicy;
});

it('treats a linked person like a new one once the workspace was disconnected', () =>
  scope(async () => {
    const { identity } = authority;
    const before = await assign((await connect()).workspaceId);
    const external = channelExternalIdentity(before, actor.externalUserId);
    const ticket = value(await identity.issue(external));
    const secret = new URL(ticket.url).hash.slice(1);
    const preview = value(await identity.preview(principal(), secret));
    const accepted = value(await identity.accept(principal(), secret, preview.revision));
    value(await identity.confirm(external, accepted.linkId, accepted.revision));
    expect(await authority.resolvePrincipal(before, actor)).not.toBeNull();

    const current = await db.getAgentChannelMetadata(before.channelId);
    await workspaces.disconnect(current!.workspaceId!);
    const after = await assign((await connect()).workspaceId);

    expect(await authority.resolvePrincipal(after, actor)).toBeNull();
    const again = value(await identity.issue(channelExternalIdentity(after, 'U1')));
    expect(again.url).toContain('/channels/link#');
    expect(await identity.preview(principal(), secret)).toMatchObject({ ok: false });
  }));
