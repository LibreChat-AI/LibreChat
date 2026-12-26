import mongoose from 'mongoose';
import { SystemRoles } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import { createRunGrantReader } from './grant';

const { TENANT_ISOLATION_STRICT } = process.env;
let server: MongoMemoryServer;
let findUser: ReturnType<typeof createMethods>['findUser'];
let getRoleByName: ReturnType<typeof createMethods>['getRoleByName'];
let userId: string;

beforeAll(async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  ({ findUser, getRoleByName } = createMethods(mongoose));
  const account = { email: 'person@example.test', provider: 'local', role: 'EDITOR' };
  const user = await tenantStorage.run({ tenantId: 'tenant-1' }, async () =>
    mongoose.models.User.create(account),
  );
  userId = String(user._id);
}, 60_000);

afterAll(async () => {
  if (TENANT_ISOLATION_STRICT === undefined) delete process.env.TENANT_ISOLATION_STRICT;
  else process.env.TENANT_ISOLATION_STRICT = TENANT_ISOLATION_STRICT;
  await mongoose.disconnect();
  await server.stop();
});

describe('what is sent with a run', () => {
  const getAppConfig = jest.fn<Promise<AppConfig>, [GetAppConfigOptions]>();
  const read = createRunGrantReader({
    findUser: (...query) => findUser(...query),
    getRoleByName: (...query) => getRoleByName(...query),
    getKey: () => 'f'.repeat(64),
    getAppConfig,
  });
  beforeEach(() => getAppConfig.mockReset().mockResolvedValue({ config: {} } as AppConfig));

  it("has the owner of a queued response read in the owner's tenant", async () => {
    await expect(findUser({ _id: userId })).rejects.toThrow(/tenant/i);
    const { keys } = await read({ userId, tenantId: 'tenant-1' });
    expect(keys.text).toHaveLength(32);
    expect(getAppConfig).toHaveBeenCalledWith(
      expect.objectContaining({ userId, role: 'EDITOR', tenantId: 'tenant-1', sealed: true }),
    );
  });

  it('has the balance settings only where balances are on', async () => {
    const balance = { enabled: true, startBalance: 500 };
    getAppConfig.mockResolvedValueOnce({ config: {}, balance } as AppConfig);
    expect(await read({ userId, tenantId: 'tenant-1' })).toMatchObject({ balance });
    getAppConfig.mockResolvedValueOnce({
      config: {},
      balance: { ...balance, enabled: false },
    } as AppConfig);
    expect(await read({ userId, tenantId: 'tenant-1' })).not.toHaveProperty('balance');
  });

  it("has the user's default role stored in the user's tenant before the run starts", async () => {
    const tenantId = 'tenant-3';
    const roles = () => mongoose.connection.collection('roles').find({ tenantId }).toArray();
    const person = await tenantStorage.run({ tenantId }, async () =>
      mongoose.models.User.create({
        email: 'new@example.test',
        provider: 'local',
        role: SystemRoles.USER,
      }),
    );
    const owner = { userId: String(person._id), tenantId };
    await read(owner, true);
    expect(await roles()).toEqual([]);
    await read(owner);
    expect(await roles()).toEqual([expect.objectContaining({ name: SystemRoles.USER })]);
  });

  it('does not read that owner in another tenant', async () => {
    await read({ userId, tenantId: 'tenant-2' });
    expect(getAppConfig).not.toHaveBeenCalledWith(expect.objectContaining({ role: 'EDITOR' }));
  });
});
