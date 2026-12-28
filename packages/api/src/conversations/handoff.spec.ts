import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createHandoffStore, tenantStorage } from '@librechat/data-schemas';
import type { HandoffStore } from '@librechat/data-schemas';
import type { NativeForkAnchorResult } from './fork';
import { publishHandoffTerminal, createHandoffTurn, createSessionHandoff } from './handoff';

const scope = { userId: 'owner', tenantId: 'tenant' };
const copied: NativeForkAnchorResult = {
  status: 'copied',
  conversationId: 'copy',
  anchor: { sourceMessageId: 'tip', messageId: 'mapped' },
};
const draft = () => ({
  selection: {
    conversationId: 'source',
    anchor: 'tip',
    lineage: ['root', 'tip'],
    transcript: 'a'.repeat(64),
  },
  targetAgent: 'agent',
  input: 'continue from here',
  expiresAt: new Date(Date.now() + 60_000),
});

let mongo: MongoMemoryServer;
let clients: MongoClient[];
let stores: HandoffStore[];
beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  clients = await Promise.all([0, 1].map(() => new MongoClient(mongo.getUri()).connect()));
  stores = await Promise.all(clients.map((client) => createHandoffStore(client.db())));
}, 30_000);
afterAll(async () => {
  await Promise.all(clients?.map((client) => client.close()) ?? []);
  await mongo?.stop();
});

function fixture() {
  const authorize = jest.fn(async (): Promise<object | false> => ({}));
  const fork = jest.fn(async (): Promise<NativeForkAnchorResult> => copied);
  const service = (store = stores[0]) =>
    createSessionHandoff({ store, authorize, fork, logger: { error: jest.fn() } });
  return { authorize, fork, service };
}

it('claims once across peers; a stored fork is only a fact and never a start receipt', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork, authorize } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    request.selection.lineage[0] = 'changed';
    request.targetAgent = 'substitute';
    const peer = service(stores[1]);
    const results = await Promise.all([
      service().copy(scope, id, request.input),
      peer.copy(scope, id, request.input),
    ]);
    expect(results).toContainEqual({ status: 'copied', fact: copied });
    expect(fork).toHaveBeenCalledTimes(1);
    expect(fork).toHaveBeenCalledWith(
      expect.objectContaining({
        originalConvoId: 'source',
        targetMessageId: 'tip',
        requestUserId: 'owner',
        expectedLineage: ['root', 'tip'],
        transcriptOnly: true,
      }),
    );
    expect(authorize).toHaveBeenLastCalledWith(
      scope,
      expect.objectContaining({ targetAgent: 'agent' }),
    );
    await expect(peer.copy(scope, id, request.input)).resolves.toEqual({
      status: 'copied',
      fact: copied,
    });
    expect(fork).toHaveBeenCalledTimes(1);
  }));

it('requires exact input and live owner, tenant, and target scope even on replay', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork, authorize } = fixture();
    const request = draft();
    const handoff = service();
    const { id } = await handoff.issue(scope, request);
    await expect(handoff.copy(scope, id, request.input + ' ')).resolves.toEqual({
      status: 'denied',
    });
    for (const other of [
      { ...scope, userId: 'other' },
      { ...scope, tenantId: 'other' },
    ]) {
      await tenantStorage.run(other, async () => {
        await expect(handoff.copy(other, id, request.input)).resolves.toEqual({ status: 'denied' });
        await expect(handoff.copy(scope, id, request.input)).resolves.toEqual({ status: 'denied' });
      });
    }
    expect(fork).not.toHaveBeenCalled();
    await expect(handoff.copy(scope, id, request.input)).resolves.toMatchObject({
      status: 'copied',
    });
    authorize.mockResolvedValue(false);
    await expect(handoff.copy(scope, id, request.input)).resolves.toEqual({ status: 'denied' });
    expect(fork).toHaveBeenCalledTimes(1);
  }));

it('does not reacquire a committed claim after its acknowledgment is lost', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    const lost = service({
      ...stores[0],
      async claim(...args) {
        await stores[0].claim(...args);
        throw new Error('reply lost');
      },
    });
    await expect(lost.copy(scope, id, request.input)).resolves.toEqual({ status: 'unconfirmed' });
    await expect(service(stores[1]).copy(scope, id, request.input)).resolves.toEqual({
      status: 'unconfirmed',
    });
    expect(fork).not.toHaveBeenCalled();
  }));

it.each(['fork', 'fact'] as const)('never copies again after a lost %s acknowledgment', (step) =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    if (step === 'fork') fork.mockRejectedValueOnce(new Error('reply lost'));
    const worker =
      step === 'fork'
        ? service()
        : service({
            ...stores[0],
            async record(...args) {
              await stores[0].record(...args);
              throw new Error('reply lost');
            },
          });
    await expect(worker.copy(scope, id, request.input)).resolves.toEqual({ status: 'unconfirmed' });
    await expect(service(stores[1]).copy(scope, id, request.input)).resolves.toEqual(
      step === 'fork' ? { status: 'unconfirmed' } : { status: 'copied', fact: copied },
    );
    expect(fork).toHaveBeenCalledTimes(1);
  }),
);

it('never grants generation admission from a copy whose fact acknowledgment was lost', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    const lost = service({
      ...stores[0],
      async record(...args) {
        await stores[0].record(...args);
        throw new Error('reply lost');
      },
    });
    await expect(lost.prepare(scope, id, request.input)).resolves.toEqual({
      status: 'unconfirmed',
    });
    const peer = service(stores[1]);
    await expect(peer.prepare(scope, id, request.input)).resolves.toEqual({
      status: 'copied',
      fact: copied,
    });
    expect(fork).toHaveBeenCalledTimes(1);
  }));

it.each([
  { receiptDays: undefined, kept: 7 },
  { receiptDays: 30, kept: 30 },
])('keeps the receipt for $kept days when set to $receiptDays', ({ receiptDays, kept }) =>
  tenantStorage.run(scope, async () => {
    const request = draft();
    const { id } = await fixture().service().issue(scope, request);
    const record = jest.fn(stores[0].record);
    const before = Date.now();
    await createSessionHandoff({
      store: { ...stores[0], record },
      authorize: async () => ({}),
      fork: async () => copied,
      logger: { error: jest.fn() },
      receiptDays,
    }).copy(scope, id, request.input);

    const dates = record.mock.calls[0][4];
    expect(dates.deadline).toEqual(request.expiresAt);
    const days = (dates.keepUntil.getTime() - before) / (24 * 60 * 60_000);
    expect(days).toBeGreaterThanOrEqual(kept);
    expect(days).toBeLessThan(kept + 0.01);
  }),
);

it('refuses to replay a recorded copy once the proposal has expired', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    await expect(service().copy(scope, id, request.input)).resolves.toMatchObject({
      status: 'copied',
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(request.expiresAt.getTime());
    try {
      await expect(service().prepare(scope, id, request.input)).resolves.toEqual({
        status: 'denied',
      });
    } finally {
      clock.mockRestore();
    }
    expect(fork).toHaveBeenCalledTimes(1);
  }));

it('does not call the fork when live scope is revoked after claim or the intent expires', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork, authorize } = fixture();
    const request = draft();
    const expiry = await service().issue(scope, request);
    const revoke = await service().issue(scope, request);
    authorize.mockResolvedValueOnce({}).mockResolvedValueOnce(false);
    await expect(service().copy(scope, revoke.id, request.input)).resolves.toEqual({
      status: 'denied',
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(request.expiresAt.getTime());
    try {
      await expect(service().copy(scope, expiry.id, request.input)).resolves.toEqual({
        status: 'denied',
      });
    } finally {
      clock.mockRestore();
    }
    expect(fork).not.toHaveBeenCalled();
  }));

it.each([
  { status: 'unconfirmed' },
  { ...copied, anchor: { ...copied.anchor, sourceMessageId: 'sibling' } },
] satisfies NativeForkAnchorResult[])('does not record or retry an unproven fork: %o', (outcome) =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const { input, ...request } = draft();
    const { id } = await service().issue(scope, { ...request, input });
    fork.mockResolvedValueOnce(outcome);
    await expect(service().copy(scope, id, input)).resolves.toEqual({ status: 'unconfirmed' });
    await expect(stores[1].read(scope, id)).resolves.not.toHaveProperty('fact');
    await expect(service(stores[1]).copy(scope, id, input)).resolves.toEqual({
      status: 'unconfirmed',
    });
    expect(fork).toHaveBeenCalledTimes(1);
  }),
);

it('does not guess at the copy outcome when the intent or fact cannot be read', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const request = draft();
    const { id } = await service().issue(scope, request);
    const unavailable = service({
      ...stores[0],
      read: async () => {
        throw new Error('read unavailable');
      },
    });
    await expect(unavailable.copy(scope, id, request.input)).resolves.toEqual({
      status: 'unconfirmed',
    });
    expect(fork).not.toHaveBeenCalled();
  }));

const turn = {
  agentId: 'agent',
  conversationId: 'copy',
  parentMessageId: 'mapped',
  clientRequestId: 'request',
  userMessageId: 'user-message',
  responseMessageId: 'response-message',
  generationId: 'generation',
  generationCreatedAt: 100,
};

it('binds only the copied anchor and settles only the exact bound turn', () =>
  tenantStorage.run(scope, async () => {
    const { service, fork } = fixture();
    const handoff = service();
    const request = draft();
    const { id } = await handoff.issue(scope, request);
    const prepared = await handoff.prepare(scope, id, request.input);
    if (prepared.status !== 'copied' || prepared.confirmed == null) {
      throw new Error('Expected a newly acknowledged copy');
    }
    expect(prepared.fact).toEqual(copied);
    const admission = handoff.admit(scope, prepared.confirmed);
    await expect(
      admission.bind(
        scope,
        request.input,
        { ...turn, parentMessageId: 'tip' },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'HANDOFF_NOT_ADMITTED' });
    const { settle } = await admission.bind(
      scope,
      request.input,
      turn,
      new AbortController().signal,
    );
    await expect(stores[1].read(scope, id)).resolves.toMatchObject({
      admission: { status: 'bound' },
    });
    await settle({ ...turn, userMessageId: 'other-message' });
    await expect(stores[1].read(scope, id)).resolves.toMatchObject({
      admission: { status: 'bound' },
    });
    await settle(turn);
    await expect(stores[1].read(scope, id)).resolves.toMatchObject({
      admission: { status: 'settled' },
    });
    await expect(
      admission.bind(scope, request.input, turn, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'HANDOFF_NOT_ADMITTED' });
    const replay = await service(stores[1]).prepare(scope, id, request.input);
    expect(replay).toEqual({ status: 'copied', fact: copied });
    expect(fork).toHaveBeenCalledTimes(1);
  }));

it.each(['lost acknowledgment', 'revoked authority', 'abort'] as const)(
  'never grants or reopens admission after %s at the bind',
  (failure) =>
    tenantStorage.run(scope, async () => {
      const { service, authorize, fork } = fixture();
      const controller = new AbortController();
      const handoff = service({
        ...stores[0],
        async bind(...args) {
          const bound = await stores[0].bind(...args);
          if (failure === 'lost acknowledgment') throw new Error('reply lost');
          if (failure === 'revoked authority') authorize.mockResolvedValueOnce(false);
          if (failure === 'abort') controller.abort();
          return bound;
        },
      });
      const request = draft();
      const { id } = await handoff.issue(scope, request);
      const prepared = await handoff.prepare(scope, id, request.input);
      if (prepared.status !== 'copied' || prepared.confirmed == null) {
        throw new Error('Expected a newly acknowledged copy');
      }
      await expect(
        handoff
          .admit(scope, prepared.confirmed)
          .bind(scope, request.input, turn, controller.signal),
      ).rejects.toMatchObject({ code: 'HANDOFF_NOT_ADMITTED' });
      await expect(stores[1].read(scope, id)).resolves.toMatchObject({
        admission: { status: 'bound' },
      });
      const replay = await service(stores[1]).prepare(scope, id, request.input);
      expect(replay).toEqual({ status: 'copied', fact: copied });
      expect(fork).toHaveBeenCalledTimes(1);
    }),
);

it('admits the redacted text its turn was confirmed with, and no other', () =>
  tenantStorage.run(scope, async () => {
    const handoff = fixture().service();
    const request = draft();
    const { id } = await handoff.issue(scope, request);
    const prepared = await handoff.prepare(scope, id, request.input, 'Redacted');
    if (prepared.status !== 'copied' || prepared.confirmed == null) {
      throw new Error('Expected a newly acknowledged copy');
    }
    /** Another process can go on with what was confirmed, and never needs the original. */
    const confirmed = JSON.parse(JSON.stringify(prepared.confirmed));
    expect(JSON.stringify(confirmed)).not.toContain(request.input);
    const admission = fixture().service(stores[1]).admit(scope, confirmed);
    const { signal } = new AbortController();
    await expect(admission.bind(scope, request.input, turn, signal)).rejects.toMatchObject({
      code: 'HANDOFF_NOT_ADMITTED',
    });
    await expect(admission.bind(scope, 'Redacted', turn, signal)).resolves.toMatchObject({ id });
  }));

it('keeps a recorded copy unconfirmed if authority is lost after copying', () =>
  tenantStorage.run(scope, async () => {
    const { service, authorize } = fixture();
    const handoff = service();
    const request = draft();
    const { id } = await handoff.issue(scope, request);
    authorize.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce(false);
    await expect(handoff.prepare(scope, id, request.input)).resolves.toEqual({
      status: 'unconfirmed',
    });
    await expect(stores[1].read(scope, id)).resolves.toMatchObject({ fact: copied });
  }));

it.each([
  [undefined, null, true],
  ['tenant', 'tenant', true],
  ['tenant', null, false],
  ['tenant', 'other', false],
  [undefined, 'tenant', false],
] as const)(
  'checks admission from tenant %s with authenticated tenant %s',
  (owner, tenantId, allowed) => {
    const scope = { userId: 'owner', tenantId: owner };
    return tenantStorage.run(scope, async () => {
      const handoff = fixture().service();
      const request = draft();
      const { id } = await handoff.issue(scope, request);
      const prepared = await handoff.prepare(scope, id, request.input);
      if (prepared.status !== 'copied' || prepared.confirmed == null)
        throw new Error('No admission');
      const begin = jest.fn(async () => {});
      const bound = createHandoffTurn(
        handoff.admit(scope, prepared.confirmed),
        { userId: scope.userId, tenantId },
        request.input,
        { ...turn, clientRequestId: id },
        new AbortController().signal,
        begin,
      );
      if (bound == null) throw new Error('No bound turn');
      if (!allowed) {
        await expect(bound.admitAgent(turn.agentId)).rejects.toMatchObject({
          code: 'HANDOFF_NOT_ADMITTED',
        });
        expect(begin).not.toHaveBeenCalled();
        await expect(stores[1].read(scope, id)).resolves.not.toHaveProperty('admission');
        return;
      }
      await bound.admitAgent(turn.agentId);
      expect(begin).toHaveBeenCalledTimes(1);
      bound.verify(
        { ...turn, messageId: turn.userMessageId },
        turn.responseMessageId,
        turn.parentMessageId,
      );
      const claim = {
        streamId: turn.generationId,
        createdAt: turn.generationCreatedAt,
        status: 'complete',
      } as const;
      const response = {
        conversationId: turn.conversationId,
        parentMessageId: turn.userMessageId,
        messageId: turn.responseMessageId,
      };
      const publication = { persistenceFailed: false };
      const publish = async () => publication;
      await publishHandoffTerminal(undefined, claim, response, false, publish);
      await publishHandoffTerminal(bound, claim, response, false, async () => ({
        persistenceFailed: true,
      }));
      await publishHandoffTerminal(bound, claim, response, false, async () => ({
        ...publication,
        publicationFenced: true as const,
      }));
      await publishHandoffTerminal(bound, claim, response, true, publish);
      await publishHandoffTerminal(bound, { ...claim, createdAt: 101 }, response, false, publish);
      await expect(stores[1].read(scope, id)).resolves.toMatchObject({
        admission: { status: 'bound' },
      });
      await expect(
        publishHandoffTerminal(bound, claim, response, false, async () => {
          await expect(stores[1].read(scope, id)).resolves.toMatchObject({
            admission: { status: 'bound' },
          });
          return publication;
        }),
      ).resolves.toBe(publication);
      await expect(stores[1].read(scope, id)).resolves.toMatchObject({
        admission: { status: 'settled' },
      });
    });
  },
);
