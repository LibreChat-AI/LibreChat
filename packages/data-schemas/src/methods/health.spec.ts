import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createHealthMethods } from './health';

const { pingDatabase } = createHealthMethods(mongoose);
let server: MongoMemoryServer;

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

it('answers while the database can be reached, and rejects otherwise', async () => {
  await expect(pingDatabase()).rejects.toThrow('The database is not connected');

  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { serverSelectionTimeoutMS: 300 });
  await expect(pingDatabase()).resolves.toBeUndefined();

  await server.stop();
  await expect(pingDatabase()).rejects.toThrow();
});
