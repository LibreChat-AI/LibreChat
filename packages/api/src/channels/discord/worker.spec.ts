import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import {
  createDiscordAckMarker,
  createDiscordEffectStorage,
  createDiscordInboxStorage,
  createDiscordWebhookPause,
  tenantStorage,
} from '@librechat/data-schemas';
import { encryptCredential, decryptCredential } from '~/crypto/credentials';
import { createDiscordWebhookClient } from './webhook';
import { createDiscordCommandWorker } from './worker';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'ab'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

describe.each(['standalone', 'replica set'])(
  'Discord private command processing on %s',
  (topology) => {
    const db = new mongoose.Mongoose();
    let mongo: MongoMemoryServer | MongoMemoryReplSet;
    const tenantId = 'private-commands';
    const scoped = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
    const applicationId = '123';
    const request = jest.fn<Promise<Response>, [string, RequestInit?]>();
    const dropped = jest.fn();
    const effects = createDiscordEffectStorage(db);
    const inbox = createDiscordInboxStorage(db, randomBytes(32));
    const mark = createDiscordAckMarker(db);
    let linked = false;
    const execute = jest.fn(async (value: { command: string }) => {
      if (value.command === 'confirm') linked = true;
      return { content: linked ? 'Linked' : 'Not linked' };
    });
    const work = createDiscordCommandWorker({
      effects,
      execute,
      dropped,
      encrypt: encryptCredential,
      decrypt: decryptCredential,
      webhook: createDiscordWebhookClient({
        fetch: request,
        pause: createDiscordWebhookPause(db),
        rate: jest.fn(),
      }),
      timeoutMs: async () => 2000,
      scoped: (scope, run) => tenantStorage.run({ tenantId: scope }, run),
    });
    const shape = {
      applicationId,
      actorId: '23',
      channelId: '34',
      guildId: '45',
      installationId: randomUUID(),
      applicationRevision: randomUUID(),
      installationRevision: randomUUID(),
      bindingRevision: randomUUID(),
      registrationGeneration: randomUUID(),
    };
    const submit = async (
      eventId: string,
      command: 'status' | 'confirm',
      now = new Date(),
      ttl = 60000,
    ) => {
      const event = { ...shape, command, eventId, token: 'private-' + eventId };
      const payload = await encryptCredential(JSON.stringify(event));
      return scoped(() =>
        inbox.submit(
          {
            ...{
              applicationId,
              actorId: shape.actorId,
              guildId: shape.guildId,
              channelId: shape.channelId,
            },
            eventId,
            confirmation: command === 'confirm',
            awaitFlush: true,
            bodyHash: 'ab'.repeat(32),
            encryptedPayload: payload,
            expiresAt: new Date(+now + ttl),
          },
          now,
        ),
      );
    };
    beforeAll(async () => {
      mongo =
        topology === 'standalone'
          ? await MongoMemoryServer.create()
          : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
      await db.connect(mongo.getUri(), { autoIndex: false });
    }, 60000);
    beforeEach(async () => {
      await db.models.DiscordInbox.collection.deleteMany({});
      request.mockReset();
      execute.mockClear();
      dropped.mockClear();
      linked = false;
    });
    afterAll(async () => {
      await db.disconnect();
      await mongo?.stop();
    });

    it('lets a later status observe a confirmed effect while its private delivery backs off', async () => {
      await submit('1', 'confirm');
      expect(await work()).toBe(false);
      await scoped(() => mark(applicationId, '1'));
      request.mockResolvedValueOnce(Response.json({ id: '90' }));
      expect(await work()).toBe(true);
      expect(linked).toBe(true);
      request.mockResolvedValueOnce(Response.json({ retry_after: 20 }, { status: 429 }));
      expect(await work()).toBe(true);
      await submit('2', 'status');
      await scoped(() => mark(applicationId, '2'));
      await work();
      request.mockResolvedValueOnce(Response.json({ id: '91' }));
      await work();
      expect(
        request.mock.calls.map(([url, init]) => [url.split('/').slice(-3)[0], init?.method]),
      ).toEqual([
        ['private-1', 'GET'],
        ['private-1', 'PATCH'],
        ['private-2', 'PATCH'],
      ]);
      expect(JSON.parse(String(request.mock.calls[2][1]?.body)).content).toBe('Linked');
    });

    it('prepares status immediately, waits for the flush and retries an early PATCH 404 exactly once', async () => {
      await submit('6', 'status');
      await work();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await work()).toBe(false);
      expect(request).not.toHaveBeenCalled();
      await scoped(() => mark(applicationId, '6'));
      request.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await work();
      expect(dropped).not.toHaveBeenCalled();
      const receipt = await db.models.DiscordInbox.collection.findOne({ eventId: '6' });
      expect(receipt?.availableAt).toBeInstanceOf(Date);
      expect(receipt?.ackDeadline).toBeUndefined();
      // Advance the persisted retry deadline without sleeping or changing MongoDB's clock.
      await db.models.DiscordInbox.collection.updateOne(
        { eventId: '6' },
        { $set: { availableAt: new Date(0) } },
      );
      request.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await work();
      expect(dropped).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'PATCH']);
    });

    it('delivers after the fallback when the gateway marker is missing', async () => {
      await submit('7', 'status', new Date(Date.now() - 3100));
      await work();
      request.mockResolvedValueOnce(Response.json({ id: '23' }));
      await work();
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0][1]?.method).toBe('PATCH');
      expect(dropped).not.toHaveBeenCalled();
    });

    it('retries an early confirmation GET 404 at the original deadline before applying consent', async () => {
      await submit('8', 'confirm');
      await scoped(() => mark(applicationId, '8'));
      const inbox = db.models.DiscordInbox.collection;
      const admitted = await inbox.findOne({ eventId: '8' });
      request.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await work();
      expect(execute).not.toHaveBeenCalled();
      expect(dropped).not.toHaveBeenCalled();
      const deferred = await inbox.findOne({ eventId: '8' });
      expect(deferred?.availableAt).toEqual(admitted?.ackDeadline);
      expect(deferred?.ackDeadline).toBeUndefined();
      await inbox.updateOne({ eventId: '8' }, { $set: { availableAt: new Date(0) } });
      request.mockResolvedValueOnce(Response.json({ id: '90' }));
      await work();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    });

    it('discards a confirmation whose deferred response never landed', async () => {
      await submit('3', 'confirm', new Date(Date.now() - 3100));
      request.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await work();
      expect(execute).not.toHaveBeenCalled();
      expect(dropped).toHaveBeenCalledTimes(1);
      expect((await submit('3', 'confirm')).ok).toBe(true);
      expect(await work()).toBe(false);
    });

    it('recovers a transient acknowledgement lookup and drops near-expiry tokens before effects', async () => {
      await submit('4', 'confirm', new Date(Date.now() - 3100));
      request.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await work();
      expect(execute).not.toHaveBeenCalled();
      await db.models.DiscordInbox.collection.updateOne(
        { eventId: '4' },
        { $set: { availableAt: new Date(0) } },
      );
      request.mockResolvedValueOnce(Response.json({ id: '90' }));
      await work();
      expect(execute).toHaveBeenCalledTimes(1);
      request.mockResolvedValueOnce(Response.json({ id: '90' }));
      await work();
      await submit('5', 'confirm', new Date(Date.now() - 3100), 3900);
      await work();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(3);
    });
  },
);
