import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createSessionMethods } from '~/methods/session';
import { createSessionModel } from '~/models/session';

it('prevents duplicate durable refresh-token sessions even with automatic indexes disabled', async () => {
  const server = await MongoMemoryServer.create();
  const db = new mongoose.Mongoose();
  try {
    await db.connect(server.getUri(), { autoIndex: false });
    const Session = createSessionModel(db);
    const { ensureSessionIndexes } = createSessionMethods(db);
    await ensureSessionIndexes();

    const row = {
      user: new mongoose.Types.ObjectId(),
      refreshTokenHash: 'same-session-token-hash',
      expiration: new Date(Date.now() + 60_000),
    };
    await Session.create(row);
    await expect(Session.create(row)).rejects.toMatchObject({ code: 11000 });
    await Session.create({ ...row, user: new mongoose.Types.ObjectId() });
  } finally {
    await db.disconnect();
    await server.stop();
  }
});
