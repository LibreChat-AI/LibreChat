import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import {
  MCPTokenStorage,
  ReauthenticationRequiredError,
  MCPTokenStorageUnavailableError,
} from './tokens';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ||= 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const userId = new mongoose.Types.ObjectId().toString();
const serverName = 'reports';
const tenant = 'scheduled-tenant';
const stored = { access_token: 'fixture-access', token_type: 'Bearer', expires_in: 3600 };

it('reopens stored direct OAuth without a browser and keeps absence distinct from storage failure', async () => {
  const writer = new mongoose.Mongoose();
  const worker = new mongoose.Mongoose();
  let mongo: MongoMemoryServer | undefined;
  try {
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    createModels(writer);
    worker.set('bufferCommands', false);
    createModels(worker);
    await Promise.all([writer.connect(mongo.getUri()), worker.connect(mongo.getUri())]);
    const write = createMethods(writer);
    const read = createMethods(worker);
    await tenantStorage.run({ tenantId: tenant, userId }, () =>
      MCPTokenStorage.storeTokens({
        ...write,
        userId,
        serverName,
        tokens: stored,
        clientInfo: { client_id: 'fixture-client' },
      }),
    );

    const tokens = (scope = tenant, owner = userId, server = serverName) =>
      tenantStorage.run({ tenantId: scope, userId: owner }, () =>
        MCPTokenStorage.getTokens({ userId: owner, serverName: server, findToken: read.findToken }),
      );
    await expect(tokens()).resolves.toMatchObject({ access_token: stored.access_token });
    await expect(tokens('other-tenant')).rejects.toBeInstanceOf(ReauthenticationRequiredError);
    await expect(tokens(tenant, new mongoose.Types.ObjectId().toString())).rejects.toBeInstanceOf(
      ReauthenticationRequiredError,
    );
    await expect(tokens(tenant, userId, 'other-server')).rejects.toBeInstanceOf(
      ReauthenticationRequiredError,
    );
    await tenantStorage.run({ tenantId: tenant, userId }, () =>
      write.deleteTokens({ userId, type: 'mcp_oauth', identifier: `mcp:${serverName}` }),
    );
    await expect(tokens()).rejects.toBeInstanceOf(ReauthenticationRequiredError);

    await worker.disconnect();
    await expect(tokens()).rejects.toBeInstanceOf(MCPTokenStorageUnavailableError);
  } finally {
    await Promise.all([writer.disconnect(), worker.disconnect()]);
    await mongo?.stop();
  }
}, 60_000);
