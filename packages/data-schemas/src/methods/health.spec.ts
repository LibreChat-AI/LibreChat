import net from 'node:net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AddressInfo, Server, Socket } from 'node:net';
import { createHealthMethods } from './health';

const { pingDatabase } = createHealthMethods(mongoose);
let database: MongoMemoryServer;
let proxy: Server;
/** Has the proxy lose the connection that carries the next ping, without closing it. */
let lose = false;
const sockets = new Set<Socket>();

beforeAll(async () => {
  database = await MongoMemoryServer.create();
  const port = Number(new URL(database.getUri()).port);
  proxy = net.createServer((client) => {
    const server = net.connect(port, '127.0.0.1');
    let lost = false;
    sockets.add(client).add(server);
    client.on('data', (data) => {
      if (lose && data.includes('\x10ping\x00')) {
        lose = false;
        lost = true;
      }
      if (!lost) server.write(data);
    });
    server.on('data', (data) => void (lost || client.write(data)));
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
    client.on('error', () => undefined);
    server.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
  sockets.forEach((socket) => socket.destroy());
  await new Promise((resolve) => proxy.close(resolve));
});

it('answers while the database can be reached, and rejects otherwise', async () => {
  await expect(pingDatabase(1000)).rejects.toThrow('The database is not connected');

  const { port } = proxy.address() as AddressInfo;
  await mongoose.connect(`mongodb://127.0.0.1:${port}/test`, { serverSelectionTimeoutMS: 500 });
  await expect(pingDatabase(1000)).resolves.toBeUndefined();

  lose = true;
  await expect(pingDatabase(300)).rejects.toThrow();
  expect(lose).toBe(false);
  await expect(pingDatabase(1000)).resolves.toBeUndefined();

  await database.stop();
  await expect(pingDatabase(300)).rejects.toThrow();
});
