import mongoose, { Types } from 'mongoose';
import { createModels } from '@librechat/data-schemas';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AppConfig } from '@librechat/data-schemas';
import type { CommandStartedEvent } from 'mongodb';
import { reconcileCodeEnvironmentLifecycle } from './lifecycle';

describe('agent reference sweep checkpoint', () => {
  let server: MongoMemoryServer;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri(), {
      autoIndex: false,
      autoCreate: false,
      monitorCommands: true,
    });
    createModels(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server?.stop();
  });

  test('concurrent initializers share a cursor and resume within the captured bound', async () => {
    const run = () =>
      reconcileCodeEnvironmentLifecycle({
        mongoose,
        getAppConfig: async () => ({}) as AppConfig,
        limit: 1,
      });
    const name = 'code_environment_reconciliation';
    const checkpoints = mongoose.connection.db!.collection<{ _id: string }>(name);
    const key = { _id: 'agent-reference-cleanup' };
    await expect(Promise.all([run(), run()])).resolves.toEqual([true, true]);
    expect(await checkpoints.findOne(key)).toEqual({ ...key, lastId: null, upperId: null });

    const owner = new Types.ObjectId();
    await mongoose.models.User.collection.insertOne({ _id: owner });
    const environments = mongoose.models.CodeEnvironment.collection;
    const insert = async () => {
      const _id = new Types.ObjectId();
      await environments.insertOne({
        _id,
        createdBy: owner,
        pendingAgentReferences: [{ reservationId: 'expired', expiresAt: new Date(0) }],
      });
      return _id;
    };
    const first = await insert();
    const bound = await insert();
    await expect(run()).resolves.toBe(false);
    expect(await checkpoints.findOne(key)).toEqual({ ...key, lastId: first, upperId: bound });

    const later = await insert();
    const client = mongoose.connection.getClient();
    const commands: string[] = [];
    const record = ({ commandName, command }: CommandStartedEvent) => {
      if (command[commandName] === name) commands.push(commandName);
    };
    client.on('commandStarted', record);
    try {
      await expect(run()).resolves.toBe(false);
    } finally {
      client.off('commandStarted', record);
    }
    expect(commands).toEqual(['findAndModify', 'update']);
    expect(await checkpoints.findOne(key)).toEqual({ ...key, lastId: null, upperId: null });
    expect(await environments.findOne({ _id: bound })).toMatchObject({
      pendingAgentReferences: [],
    });
    expect(await environments.findOne({ _id: later })).toMatchObject({
      pendingAgentReferences: [{ reservationId: 'expired' }],
    });
  });
});
