import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { expect, test } from '@playwright/test';
import { prepareAuthIndexes } from '../../../setup/indexes';
import { getMongoUri } from '../../../setup/env';

/** Uses an empty database of its own on the run's MongoDB, which no server has indexed. */
test('auth setup indexes an empty database before anyone registers @scenario:setup-auth-empty-database', async () => {
  const uri = new URL(getMongoUri());
  uri.pathname = `/auth-indexes-${randomUUID().slice(0, 8)}`;
  const client = await MongoClient.connect(uri.toString());
  const db = client.db();
  try {
    await prepareAuthIndexes(uri.toString());

    const locks = db.collection('resourcelocks');
    await locks.insertOne({ key: 'user-bootstrap' });
    await expect(locks.insertOne({ key: 'user-bootstrap' })).rejects.toMatchObject({ code: 11000 });
    const users = db.collection('users');
    await users.insertOne({ email: 'first@example.com' });
    await expect(users.insertOne({ email: 'first@example.com' })).rejects.toMatchObject({
      code: 11000,
    });

    const collections = await db.listCollections().toArray();
    expect(collections.map(({ name }) => name).sort()).toEqual([
      'resourcelocks',
      'sessions',
      'users',
    ]);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
