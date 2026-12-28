import mongoose from 'mongoose';
import { Constants } from 'librechat-data-provider';
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMethods,
  createModels,
  createDiscordAckMarker,
  createDiscordEffectStorage,
  createDiscordInboxStorage,
  createDiscordWebhookPause,
  tenantStorage,
} from '@librechat/data-schemas';
import type { DiscordPrivateReply } from './webhook';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { buildToolApprovalPayload } from '~/agents/hitl/__fixtures__/approval';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createDiscordDeploymentKeys, discordInboxScope } from './keys';
import { AgentTriggerExecutionError } from '~/agents/triggers/host';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createDiscordAskGeneration } from './generation';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordWebhookClient } from './webhook';
import { createDiscordCommandWorker } from './worker';
import { createDiscordTelemetry } from './telemetry';
import { stopGeneration } from '~/agents/stop';
import copy from './locales/en.json';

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
    const info = jest.fn<void, [string, Record<string, string | number>?]>();
    const leases = jest.fn();
    const invalid = jest.fn();
    const metrics = {
      ingress: jest.fn(),
      delivery: jest.fn(),
      lag: jest.fn(),
      rateWait: jest.fn(),
    };
    const keys = createDiscordDeploymentKeys(process.env);
    const effects = createDiscordEffectStorage(db);
    const inbox = createDiscordInboxStorage(db, randomBytes(32));
    const mark = createDiscordAckMarker(db);
    let linked = false;
    const execute = jest.fn(async (value: { command: string }): Promise<DiscordPrivateReply> => {
      if (value.command === 'confirm') linked = true;
      return { content: linked ? 'Linked' : 'Not linked' };
    });
    const owner = { userId: 'owner', revision: randomUUID(), agentId: 'agent' };
    const receipt = {
      conversationId: randomUUID(),
      streamId: 'stream',
      generationCreatedAt: 4,
      agentId: 'agent',
    };
    const ask = {
      generation: { start: jest.fn(), answer: jest.fn(), stop: jest.fn() },
      authorize: jest.fn(),
      canUse: jest.fn(),
      key: jest.fn((legacy: boolean) => Buffer.alloc(32, legacy ? 2 : 1)),
      webBase: 'https://chat.test',
      timing: async () => ({ workerPollMs: 1000, requestTimeoutMs: 2000 }),
    };
    let wallOffset = 0;
    const work = createDiscordCommandWorker({
      now: () => Date.now() + wallOffset,
      effects,
      ask,
      execute,
      dropped,
      keys,
      webhook: createDiscordWebhookClient({
        now: () => Date.now() + wallOffset,
        fetch: request,
        pause: createDiscordWebhookPause(db),
        rate: jest.fn(),
      }),
      timeoutMs: async () => 2000,
      scoped: (scope, run) => tenantStorage.run({ tenantId: scope }, run),
      telemetry: createDiscordTelemetry({
        logger: { info },
        metrics: { ...metrics, leases, invalid },
      }),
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
      command: 'status' | 'confirm' | 'ask',
      now = new Date(),
      ttl = 60000,
      visible = true,
      {
        legacy = false,
        sealedFor,
        sealer = keys,
      }: { legacy?: boolean; sealedFor?: string; sealer?: typeof keys } = {},
      extra: { reference?: string; pin?: string } = {},
    ) => {
      const event = {
        ...shape,
        ...extra,
        command,
        eventId,
        token: 'private-' + eventId,
        ...(command === 'ask' && {
          ask: { prompt: 'question', public: visible },
          ...(visible && { askOwner: owner }),
        }),
      };
      const payload = legacy
        ? await encryptCredential(JSON.stringify(event))
        : sealer.seal(
            'inbox',
            JSON.stringify(event),
            discordInboxScope(tenantId, applicationId, sealedFor ?? eventId),
          );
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
            confirmation: command === 'confirm' || command === 'ask',
            awaitFlush: true,
            publicReply: command === 'ask' && visible,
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
      ask.generation.answer.mockClear();
      dropped.mockClear();
      linked = false;
    });
    afterAll(async () => {
      await db.disconnect();
      await mongo?.stop();
    });

    it.each([false, true])(
      'prevents billable work when the original ACK never landed (public %s)',
      async (visible) => {
        ask.generation.start.mockClear();
        ask.authorize.mockResolvedValue(owner);
        await submit('48', 'ask', new Date(Date.now() - 3500), 60000, visible);
        request.mockResolvedValueOnce(new Response(null, { status: 404 }));
        await work();
        expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
        expect(ask.generation.start).not.toHaveBeenCalled();
        expect(dropped).toHaveBeenCalledTimes(1);
      },
    );
    it('runs a private fallback with worker authorization and preserves its owner for delivery', async () => {
      ask.authorize.mockResolvedValue(owner);
      ask.generation.start.mockResolvedValue(receipt);
      ask.generation.answer.mockResolvedValue({ content: 'Private answer' });
      await submit('47', 'ask', new Date(), 60000, false);
      await scoped(() => mark(applicationId, '47'));
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await work();
      expect(ask.generation.start).toHaveBeenCalledWith(
        expect.objectContaining({ ask: { prompt: 'question', public: false }, sender: owner }),
        owner.agentId,
        expect.any(Buffer),
        expect.any(AbortSignal),
      );
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await work();
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH']);
    });

    it.each([false, true])(
      'starts a turn queued by an earlier release with the key it was queued under (legacy %s)',
      async (legacy) => {
        ask.authorize.mockResolvedValue(owner);
        ask.generation.start.mockClear();
        ask.generation.start.mockResolvedValue(receipt);
        await submit(legacy ? '61' : '62', 'ask', new Date(), 60000, false, { legacy });
        await scoped(() => mark(applicationId, legacy ? '61' : '62'));
        request.mockResolvedValueOnce(Response.json({ id: '55' }));
        await work();
        expect(ask.generation.start).toHaveBeenCalledWith(
          expect.anything(),
          owner.agentId,
          Buffer.alloc(32, legacy ? 2 : 1),
          expect.any(AbortSignal),
        );
      },
    );

    it('persists a replaced generation receipt and hands off with the conversation link', async () => {
      const replacedReceipt = {
        conversationId: receipt.conversationId,
        agentId: owner.agentId,
        replaced: true as const,
      };
      const expectedLink =
        'Open the conversation in LibreChat: <https://chat.test/c/' + receipt.conversationId + '>';
      ask.authorize.mockResolvedValue(owner);
      ask.generation.start.mockResolvedValue(replacedReceipt);
      ask.generation.answer.mockResolvedValue({ content: expectedLink });
      await submit('49', 'ask', new Date(), 60000, true);
      await scoped(() => mark(applicationId, '49'));
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await work();
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await work();
      expect(ask.generation.answer).toHaveBeenCalledWith(
        replacedReceipt,
        owner.userId,
        'https://chat.test',
        false,
        undefined,
      );
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH']);
      expect(JSON.parse(String(request.mock.calls[1][1]?.body)).content).toBe(expectedLink);
    });

    it('keeps the sender stored at admission when consent moves to another user', async () => {
      ask.generation.start.mockClear();
      ask.authorize.mockResolvedValue({ ...owner, userId: 'someone-else' });
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await submit('36', 'ask');
      await scoped(() => mark(applicationId, '36'));
      expect(await work()).toBe(true);
      expect(ask.generation.start).not.toHaveBeenCalled();
    });

    it.each(['consent', 'binding', 'agent access'])(
      'withdraws a public deferred response after %s changes',
      async (reason) => {
        ask.generation.start.mockResolvedValue(receipt);
        ask.generation.stop.mockClear();
        ask.authorize.mockResolvedValueOnce(owner).mockResolvedValue(null);
        ask.canUse.mockResolvedValue(reason !== 'agent access');
        request.mockResolvedValueOnce(Response.json({ id: '55' }));
        await submit('35', 'ask');
        await scoped(() => mark(applicationId, '35'));
        expect(await work()).toBe(true);
        request
          .mockResolvedValueOnce(new Response(null, { status: 204 }))
          .mockResolvedValueOnce(Response.json({ id: '55' }));
        expect(await work()).toBe(true);
        expect(request.mock.calls.map(([, init]) => init?.method)).toEqual([
          'GET',
          'DELETE',
          'POST',
        ]);
        expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toMatchObject({ flags: 64 });
        expect(ask.generation.stop).toHaveBeenCalledTimes(reason === 'agent access' ? 1 : 0);
        expect(ask.generation.answer).not.toHaveBeenCalled();
      },
    );

    it('delivers a safe failure once when generation admission is permanently rejected', async () => {
      ask.generation.start.mockRejectedValueOnce(
        new AgentTriggerExecutionError('private reason', {
          mode: 'fire',
          certainty: 'definite',
          retryable: false,
        }),
      );
      ask.authorize.mockResolvedValue(owner);
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await submit('37', 'ask');
      await scoped(() => mark(applicationId, '37'));
      await work();
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await work();
      expect(request.mock.calls[1][1]?.method).toBe('PATCH');
      expect(JSON.parse(String(request.mock.calls[1][1]?.body)).content).toBe(
        "Couldn't start your answer. Try /ask again.",
      );
    });

    it.each([false, true])(
      'tells only the member where to sign in when the run needs it (public %s)',
      async (visible) => {
        ask.generation.start.mockRejectedValueOnce(
          new AgentTriggerExecutionError('private reason', {
            mode: 'fire',
            certainty: 'definite',
            retryable: false,
            code: 'background_sign_in_required',
          }),
        );
        ask.authorize.mockResolvedValue(owner);
        const eventId = visible ? '39' : '38';
        request.mockImplementation(async (_url, init) =>
          init?.method === 'DELETE'
            ? new Response(null, { status: 204 })
            : Response.json({ id: '55' }),
        );
        await submit(eventId, 'ask', new Date(), 60000, visible);
        await scoped(() => mark(applicationId, eventId));
        /** Jobs of earlier tests may be due too, so only the calls of this one are read. */
        for (let round = 0; round < 4; round++) await work();
        const calls = request.mock.calls
          .filter(([url]) => String(url).includes(`private-${eventId}`))
          .map(([, init]) => init);
        expect(calls.map((init) => init?.method)).toEqual(
          visible ? ['GET', 'DELETE', 'POST'] : ['GET', 'PATCH'],
        );
        const reply = JSON.parse(String(calls[calls.length - 1]?.body));
        expect(reply.content).toContain('Then run /ask again.');
        expect(reply.components[0].components).toEqual([
          { type: 2, style: 5, label: 'Sign in', url: 'https://chat.test/background-sign-in' },
        ]);
        if (visible) expect(reply.flags).toBe(64);
      },
    );

    it.each([-60_000, 60_000])(
      'honors a fresh Mongo lease with a worker clock offset of %i ms',
      async (offset) => {
        wallOffset = offset;
        try {
          await submit('811', 'status');
          await scoped(() => mark(applicationId, '811'));
          request.mockResolvedValue(new Response(null, { status: 204 }));
          expect(await work()).toBe(true);
          expect(await work()).toBe(true);
          expect(request).toHaveBeenCalled();
        } finally {
          wallOffset = 0;
        }
      },
    );

    it.each([
      buildToolApprovalPayload([{ name: 'lookup', arguments: {}, tool_call_id: 'call' }]),
      { type: 'ask_user_question' as const, question: { question: 'Which city?' } },
    ])('replaces a delivered $type link after Stop and job cleanup', async (payload) =>
      scoped(async () => {
        createModels(db);
        const methods = createMethods(db);
        const store = new InMemoryJobStore();
        const jobs = new GenerationJobManagerClass();
        jobs.configure({
          jobStore: store,
          eventTransport: new InMemoryEventTransport(),
          isRedis: false,
        });
        jobs.initialize();
        try {
          const user = { id: new db.Types.ObjectId().toString(), tenantId };
          const sender = { ...owner, userId: user.id };
          const conversationId = randomUUID();
          const responseMessageId = randomUUID();
          const streamId = conversationId;
          const event = { type: 'discord.ask', id: '65', occurredAt: Date.now() };
          const job = await jobs.createJob(streamId, user.id, conversationId, {
            initialMetadata: {
              tenantId,
              endpoint: 'agents',
              responseMessageId,
              trigger: { delivery: { event } },
              userMessage: {
                messageId: randomUUID(),
                parentMessageId: String(Constants.NO_PARENT),
                conversationId,
                text: 'question',
              },
            },
          });
          jobs.setContentParts(
            streamId,
            [{ type: 'text', text: 'Partial response' }],
            job.createdAt,
          );
          const action = buildPendingAction(payload, {
            streamId,
            conversationId,
            responseMessageId,
            runId: 'run',
          });
          await jobs.approvals.pause(streamId, action);
          const paused = await jobs.getJob(streamId);
          if (paused?.status !== 'requires_action') throw new Error('Expected a paused job');
          const generation = createDiscordAskGeneration({
            dispatch: jest.fn(),
            resume: jobs.getResumeState.bind(jobs),
            stop: jobs.abortJob.bind(jobs),
            job: jobs.getJob.bind(jobs),
            message: methods.getMessage,
          });
          ask.authorize.mockResolvedValue(sender);
          ask.generation.start.mockResolvedValue({
            conversationId,
            streamId,
            responseMessageId,
            generationCreatedAt: job.createdAt,
            agentId: sender.agentId,
          });
          ask.generation.answer.mockImplementation(generation.answer);
          const edits: string[] = [];
          request.mockImplementation(async (_url, init) => {
            if (init?.method === 'PATCH') edits.push(JSON.parse(String(init.body)).content);
            return Response.json({ id: '55' });
          });
          await submit('65', 'ask', new Date(), 60000, false);
          await mark(applicationId, '65');
          await work();
          await work();
          const link = 'Respond in LibreChat: <https://chat.test/c/' + conversationId + '>';
          expect(edits).toEqual([link]);
          const poll = async () => {
            await db.models.DiscordInbox.collection.updateOne(
              { eventId: '65' },
              { $unset: { availableAt: '' } },
            );
            await work();
          };
          await poll();
          await expect(
            stopGeneration(
              { streamId, user, job: paused },
              {
                jobs,
                messages: methods,
                getConvo: methods.getConvo,
                saveConvo: methods.saveConvo,
                checkpoints: { capture: jest.fn(), remove: jest.fn() },
                restoreEventProject: jest.fn(),
                settleEvent: jest.fn(),
                runs: { abort: jest.fn() },
                schedules: {
                  beginScheduledStop: jest.fn(),
                  acknowledgeScheduledStopPersistence: jest.fn(),
                  recordScheduleOutcome: jest.fn(),
                  beginFixedScheduleStop: jest.fn(),
                  bindFixedScheduleStop: jest.fn(),
                  acknowledgeFixedScheduleStop: jest.fn(),
                },
              },
            ),
          ).resolves.toMatchObject({ ok: true, value: { persistenceFailed: false } });
          await store.deleteJob(streamId, job.createdAt);
          expect(await jobs.getJob(streamId)).toBeUndefined();
          expect(
            await methods.getMessage({ user: user.id, messageId: responseMessageId }),
          ).toMatchObject({ unfinished: true, metadata: { stopped: true } });
          await poll();
          expect(edits).toEqual([link, copy.stoppedAnswer]);
        } finally {
          await jobs.destroy();
        }
      }),
    );

    it('does not count normal generation polls as failed webhook deliveries', async () => {
      ask.generation.start.mockResolvedValue(receipt);
      ask.generation.answer.mockResolvedValue(null);
      ask.authorize.mockResolvedValue(owner);
      request.mockResolvedValueOnce(Response.json({ id: '55' }));
      await submit('36', 'ask');
      await scoped(() => mark(applicationId, '36'));
      await work();
      await work();
      const saved = await db.models.DiscordInbox.collection.findOne({ eventId: '36' });
      expect(saved?.availableAt).toBeInstanceOf(Date);
      expect(saved?.attempts ?? 0).toBe(0);
    });

    it('reports a worker decision only after its storage write lands', async () => {
      info.mockClear();
      execute.mockRejectedValueOnce(new Error('transient'));
      const defer = jest.spyOn(effects, 'defer').mockRejectedValueOnce(new Error('storage down'));
      await submit('5', 'status');
      await scoped(() => mark(applicationId, '5'));
      await expect(work()).rejects.toThrow('storage down');
      expect(info.mock.calls.filter(([event]) => event === 'discord.worker.decision')).toEqual([]);
      defer.mockRestore();
    });

    it('reports no prepared reply when another worker took the row first', async () => {
      info.mockClear();
      const prepare = jest.spyOn(effects, 'prepare').mockResolvedValueOnce(false);
      await submit('9', 'status');
      await scoped(() => mark(applicationId, '9'));
      await work();
      expect(prepare).toHaveBeenCalled();
      expect(info.mock.calls.filter(([event]) => event === 'discord.worker.decision')).toEqual([]);
      prepare.mockRestore();
    });

    it('reports no discard when another worker took the row first', async () => {
      info.mockClear();
      execute.mockResolvedValueOnce({} as never);
      const discard = jest.spyOn(effects, 'discard').mockResolvedValueOnce(false);
      await submit('8', 'status');
      await scoped(() => mark(applicationId, '8'));
      await work();
      expect(discard).toHaveBeenCalled();
      expect(info.mock.calls.filter(([event]) => event === 'discord.worker.decision')).toEqual([]);
      discard.mockRestore();
    });

    it('lets a later status observe a confirmed effect while its private delivery backs off', async () => {
      info.mockClear();
      leases.mockClear();
      invalid.mockClear();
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
      const logged = (event: string, keys: string[]) =>
        info.mock.calls
          .filter(([name]) => name === event)
          .map(([, fields = {}]) => keys.map((key) => fields[key]));
      expect(
        logged('discord.worker.decision', [
          'correlationId',
          'command',
          'stage',
          'outcome',
          'reason',
        ]),
      ).toEqual([
        ['1', 'confirm', 'processing', 'prepared', 'executed'],
        ['1', 'confirm', 'reply', 'deferred', 'delivery_retry'],
        ['2', 'status', 'processing', 'prepared', 'executed'],
        ['2', 'status', 'reply', 'delivered', 'finished'],
      ]);
      expect(
        logged('discord.delivery.outcome', ['route', 'httpStatus', 'outcome', 'reason']),
      ).toEqual([
        ['GET @original', 200, 'ok', 'ack_verified'],
        ['PATCH @original', 429, 'retry', 'rate_limited'],
        ['PATCH @original', 200, 'ok', 'delivered'],
      ]);
      expect(leases.mock.calls).toEqual([[1], [-1], [1], [-1], [1], [-1], [1], [-1]]);
      expect(invalid.mock.calls).toEqual([[429]]);
    });

    it('tells the member a command failed after repeated errors instead of dropping it', async () => {
      execute
        .mockRejectedValueOnce(new Error('storage offline'))
        .mockRejectedValueOnce(new Error('storage offline'));
      await submit('76', 'status');
      await scoped(() => mark(applicationId, '76'));
      // Earlier delivery retries do not count toward the processing cap.
      await db.models.DiscordInbox.collection.updateOne(
        { eventId: '76' },
        { $set: { attempts: 4 } },
      );
      await expect(work()).resolves.toBe(true);
      const retried = await db.models.DiscordInbox.collection.findOne({ eventId: '76' });
      expect(retried).toMatchObject({ state: 'processing', attempts: 5, failures: 1 });
      await db.models.DiscordInbox.collection.updateOne(
        { eventId: '76' },
        { $set: { failures: 4, availableAt: new Date(0) } },
      );
      await expect(work()).resolves.toBe(true);
      expect(dropped).not.toHaveBeenCalled();
      const row = await db.models.DiscordInbox.collection.findOne({ eventId: '76' });
      expect(row?.state).toBe('reply');
      await expect(
        keys.open('inbox', row?.encryptedReply, discordInboxScope(tenantId, applicationId, '76')),
      ).resolves.toContain('Something went wrong');
    });

    it('idles after a sweep in which every application is blocked behind a leased head', async () => {
      const at = Date.now();
      const lane = (app: string, head: string, waiting: string) => [
        {
          tenantId,
          applicationId: app,
          eventId: head,
          fingerprint: 'f',
          state: 'processing',
          actorKey: 'actor',
          channelKey: 'channel',
          leaseId: randomUUID(),
          leaseUntil: new Date(at + 60_000),
          createdAt: new Date(at - 2000),
          expiresAt: new Date(at + 60_000),
          purgeAt: new Date(at + 60_000),
        },
        {
          tenantId,
          applicationId: app,
          eventId: waiting,
          fingerprint: 'f',
          state: 'queued',
          actorKey: 'actor',
          channelKey: 'channel',
          createdAt: new Date(at - 1000),
          expiresAt: new Date(at + 60_000),
          purgeAt: new Date(at + 60_000),
        },
      ];
      await db.models.DiscordInbox.collection.insertMany([
        ...lane('123', '91', '92'),
        ...lane('124', '93', '94'),
      ]);
      expect([await work(), await work(), await work()]).toEqual([false, false, false]);
    });

    it('executes a payload stored in the earlier format and seals its reply', async () => {
      await submit('71', 'status', new Date(), 60000, true, { legacy: true });
      await scoped(() => mark(applicationId, '71'));
      await expect(work()).resolves.toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      const stored = await db.models.DiscordInbox.collection.findOne({ eventId: '71' });
      expect(stored?.encryptedReply).toMatch(/^v4:/);
      await expect(
        keys.open(
          'inbox',
          stored?.encryptedReply,
          discordInboxScope(tenantId, applicationId, '71'),
        ),
      ).resolves.toContain('Not linked');
    });

    it('discards a payload sealed for another interaction without executing it', async () => {
      await submit('72', 'status', new Date(), 60000, true, { sealedFor: '73' });
      await scoped(() => mark(applicationId, '72'));
      await expect(work()).resolves.toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(dropped).toHaveBeenCalledTimes(1);
      await expect(
        db.models.DiscordInbox.collection.findOne({ eventId: '72' }),
      ).resolves.toMatchObject({ state: 'expired' });
    });

    it('keeps a payload sealed under a key this pod does not have for a pod that does', async () => {
      const rotated = createDiscordDeploymentKeys({ CREDS_KEY: 'cd'.repeat(32) });
      await submit('74', 'status', new Date(), 60000, true, { sealer: rotated });
      await scoped(() => mark(applicationId, '74'));
      await expect(work()).resolves.toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(dropped).not.toHaveBeenCalled();
      const row = await db.models.DiscordInbox.collection.findOne({ eventId: '74' });
      expect(row?.state).not.toBe('expired');
      expect(row?.availableAt?.getTime()).toBeGreaterThan(Date.now());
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

    it('carries the modal reference and typed code to the command and delivers both steps', async () => {
      const reference = 'lc1:pinm:abc123:' + 'A'.repeat(43);
      const reply: DiscordPrivateReply = {
        content: 'Two steps',
        components: [
          {
            type: 1,
            components: [
              { type: 2, style: 5, label: '1. Open LibreChat', url: 'https://chat.test/link' },
              {
                type: 2,
                style: 1,
                label: '2. Enter code',
                custom_id: 'lc1:pin:abc123:' + 'B'.repeat(43),
              },
            ],
          },
        ],
      };
      execute.mockResolvedValueOnce(reply);
      await submit('9', 'confirm', new Date(), 60000, true, {}, { reference, pin: 'abc234' });
      await scoped(() => mark(applicationId, '9'));
      request.mockResolvedValue(Response.json({ id: '90' }));
      await work();
      await work();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][0]).toMatchObject({
        command: 'confirm',
        reference,
        pin: 'abc234',
      });
      const patched = request.mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(JSON.parse(String(patched?.[1]?.body))).toMatchObject(reply);
    });
  },
);
