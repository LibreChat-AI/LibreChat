import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { FileContext, ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';
import type { EntityFile, EntityResolverDeps } from './entity';
import { createEntityResolver } from './entity';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let getAgents: jest.MockedFunction<EntityResolverDeps['getAgents']>;
const user = { id: new mongoose.Types.ObjectId().toString(), role: 'USER' };
const owner = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all(['Agent', 'AclEntry'].map((name) => mongoose.models[name].deleteMany({})));
  getAgents = jest.fn((filter, select) => methods.getAgents(filter, select));
});

function createResolver() {
  const scopesFor = createEntityResolver({
    user,
    getAgents,
    getResourcePermissionsMap: async ({ userId, role, resourceType, resourceIds }) =>
      methods.getEffectivePermissionsForResources(
        await methods.getUserPrincipals({ userId, role }),
        resourceType,
        resourceIds.map(String),
      ),
  });
  return async (file: EntityFile) => {
    const scopes: Array<string | undefined> = [];
    for await (const scope of scopesFor(file)) {
      scopes.push(scope);
    }
    return scopes;
  };
}

async function createAgent(
  id: string,
  fileIds: string[],
  { author = owner, shared = false }: { author?: mongoose.Types.ObjectId; shared?: boolean } = {},
): Promise<mongoose.Types.ObjectId> {
  const agent = await mongoose.models.Agent.create({
    id,
    name: id,
    provider: 'openAI',
    model: 'gpt-4o',
    author,
    tool_resources: { file_search: { file_ids: fileIds } },
  });
  if (shared) {
    await methods.grantPermission(
      PrincipalType.USER,
      user.id,
      ResourceType.AGENT,
      agent._id,
      PermissionBits.VIEW,
      owner,
    );
  }
  return agent._id;
}

const file = (file_id: string, embeddedEntities?: string[]): EntityFile => ({
  file_id,
  filename: `${file_id}.pdf`,
  context: FileContext.agents,
  ...(embeddedEntities && { metadata: { embeddedEntities } }),
});

describe('createEntityResolver', () => {
  it('lists the agents the user wrote or was given, and no other', async () => {
    await createAgent('agent_own', ['f1'], { author: new mongoose.Types.ObjectId(user.id) });
    await createAgent('agent_shared', ['f1'], { shared: true });
    await createAgent('agent_private', ['f1']);
    await createAgent('agent_other_file', ['f2'], { shared: true });
    expect(await createResolver()(file('f1'))).toStrictEqual([
      'agent_own',
      'agent_shared',
      undefined,
    ]);
  });

  it('stops listing an agent once its share is revoked', async () => {
    const resourceId = await createAgent('agent_a', ['f1'], { shared: true });
    expect(await createResolver()(file('f1', ['agent_a']))).toStrictEqual(['agent_a', undefined]);
    await methods.revokePermission({
      principalType: PrincipalType.USER,
      principalId: user.id,
      resourceType: ResourceType.AGENT,
      resourceId,
    });
    expect(await createResolver()(file('f1', ['agent_a']))).toStrictEqual([undefined]);
  });

  it('puts the agent recorded on the file before the others', async () => {
    await createAgent('agent_a', ['f1'], { shared: true });
    await createAgent('agent_b', ['f1'], { shared: true });
    expect(await createResolver()(file('f1', ['agent_b']))).toEqual([
      'agent_b',
      'agent_a',
      undefined,
    ]);
  });

  it('looks up every agent file of a turn in one query', async () => {
    await createAgent('agent_a', ['f1'], { shared: true });
    await createAgent('agent_b', ['f2'], { shared: true });
    const resolve = createResolver();
    expect(await Promise.all([resolve(file('f1')), resolve(file('f2'))])).toEqual([
      ['agent_a', undefined],
      ['agent_b', undefined],
    ]);
    expect(getAgents).toHaveBeenCalledTimes(1);
  });
});
