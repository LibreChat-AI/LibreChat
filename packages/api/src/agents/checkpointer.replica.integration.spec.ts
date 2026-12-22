import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { emptyCheckpoint, INTERRUPT } from '@langchain/langgraph-checkpoint';
import { Annotation, Command, END, interrupt, START, StateGraph } from '@langchain/langgraph';
import {
  checkpointDeletionTarget,
  createCheckpointCatalog,
  createActorCheckpointPruning,
  createCheckpointDeletionJournal,
} from '@librechat/data-schemas';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  getAgentCheckpointer,
  hasDurableAgentInterruptCheckpoint,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  LIBRECHAT_CHECKPOINT_OWNER_KEY,
  LIBRECHAT_LEGACY_CHECKPOINT_KEY,
  __resetCheckpointerForTests,
} from './checkpointer';
import { createCheckpointNamespace, checkpointOwnerNamespacePrefix } from '../stream/checkpoints';
import { openCheckpointDeletion } from './checkpoints/deletion';

const cfg = { type: 'mongo' as const };
const threadId = 'scheduled-approval';
const namespace = createCheckpointNamespace('owner', 'tenant');
const metadata = { source: 'loop' as const, step: 1, parents: {} };
let replica: MongoMemoryReplSet;
let secondary: mongoose.mongo.MongoClient;
let primaryAddress: string;
const reads: { collection: string; address: string }[] = [];

function config(checkpointId?: string, checkpointNs = ''): RunnableConfig {
  return {
    configurable: {
      thread_id: threadId,
      checkpoint_ns: checkpointNs,
      checkpoint_id: checkpointId,
      [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
    },
  };
}

/**
 * Returns once the secondary serves every write made so far. A majority write is acknowledged
 * when the secondary has the oplog entry, which is before it has applied it, so the marker is
 * read back from the secondary at the write's own cluster time.
 */
async function awaitSecondary(): Promise<void> {
  const written = mongoose.connection.getClient().startSession();
  const applied = secondary.startSession();
  try {
    const { insertedId } = await mongoose.connection
      .db!.collection('replication_barrier')
      .insertOne({}, { session: written, writeConcern: { w: 'majority' } });
    applied.advanceClusterTime(written.clusterTime!);
    applied.advanceOperationTime(written.operationTime!);
    const marker = await secondary
      .db('active_checkpoints')
      .collection('replication_barrier')
      .findOne({ _id: insertedId }, { session: applied, maxTimeMS: 10000 });
    if (!marker) throw new Error('Secondary did not apply the replication barrier');
  } finally {
    await Promise.all([written.endSession(), applied.endSession()]);
  }
}

async function withReplicationPaused(work: () => Promise<void>): Promise<void> {
  await awaitSecondary();
  const admin = secondary.db('admin');
  const configured = await admin.command({
    configureFailPoint: 'stopReplProducer',
    mode: 'alwaysOn',
  });
  try {
    await admin.command({
      waitForFailPoint: 'stopReplProducer',
      timesEntered: configured.count + 1,
      maxTimeMS: 10000,
    });
    await work();
  } finally {
    await admin.command({ configureFailPoint: 'stopReplProducer', mode: 'off' });
  }
}

beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 2 },
    instanceOpts: [
      { args: ['--setParameter', 'enableTestCommands=1'] },
      {
        args: ['--setParameter', 'enableTestCommands=1'],
        replicaMemberConfig: { priority: 0 },
      },
    ],
  });
  await mongoose.connect(replica.getUri('uri_default'), {
    dbName: 'active_checkpoints',
    readPreference: 'secondaryPreferred',
    writeConcern: { w: 1 },
    monitorCommands: true,
    serverSelectionTimeoutMS: 1000,
    heartbeatFrequencyMS: 1000,
  });
  const hello = await mongoose.connection
    .db!.admin()
    .command({ hello: 1 }, { readPreference: 'primary' });
  primaryAddress = hello.primary;
  const address = [...hello.hosts, ...(hello.passives ?? [])].find(
    (host: string) => host !== primaryAddress,
  );
  if (!address) throw new Error('Missing secondary fixture');
  secondary = await new mongoose.mongo.MongoClient(`mongodb://${address}`, {
    directConnection: true,
    readPreference: 'secondary',
  }).connect();
  mongoose.connection.getClient().on('commandStarted', (event) => {
    if (event.commandName === 'find') {
      reads.push({ collection: event.command.find, address: event.address });
    }
  });
  await getAgentCheckpointer(cfg);
}, 60000);

afterAll(async () => {
  await secondary?.close();
  await mongoose.disconnect();
  await replica?.stop();
  __resetCheckpointerForTests();
});

beforeEach(async () => {
  for (const name of [
    'agent_checkpoints',
    'agent_checkpoint_writes',
    'agent_checkpoint_deletions',
    'agent_checkpoint_stores',
    'conversations',
    'messages',
    'toolcalls',
    'sharedlinks',
  ]) {
    await mongoose.connection.db!.collection(name).deleteMany({});
  }
  reads.length = 0;
});

it.each(['checkpoint and interrupt', 'interrupt only'])(
  'verifies %s before secondary replication',
  async (lag) => {
    const saver = (await getAgentCheckpointer(cfg))!;
    const checkpoint = emptyCheckpoint();
    const input = config(checkpoint.id, 'nested-agent');
    const identity = {
      checkpointNamespace: namespace,
      checkpointNs: 'nested-agent',
      checkpointId: checkpoint.id,
      interruptId: 'exact-interrupt',
    };
    if (lag === 'interrupt only') {
      await saver.putWrites(input, [[INTERRUPT, { id: 'previous-interrupt' }]], 'approval');
      await saver.put(config(undefined, 'nested-agent'), checkpoint, metadata);
    }
    await withReplicationPaused(async () => {
      await saver.putWrites(input, [[INTERRUPT, [{ id: identity.interruptId }]]], 'approval');
      if (lag === 'checkpoint and interrupt') {
        await saver.put(config(undefined, 'nested-agent'), checkpoint, metadata);
      }
      const stale = await secondary
        .db('active_checkpoints')
        .collection('agent_checkpoint_writes')
        .findOne({
          thread_id: threadId,
          checkpoint_id: checkpoint.id,
        });
      if (lag === 'checkpoint and interrupt') expect(stale).toBeNull();
      else expect(stale).not.toBeNull();

      reads.length = 0;
      await expect(hasDurableAgentInterruptCheckpoint(threadId, cfg, identity)).resolves.toBe(true);
      expect(reads).toEqual([
        { collection: 'agent_checkpoints', address: primaryAddress },
        { collection: 'agent_checkpoint_writes', address: primaryAddress },
      ]);
      await expect(
        hasDurableAgentInterruptCheckpoint(threadId, cfg, { ...identity, interruptId: 'wrong' }),
      ).resolves.toBe(false);
      await expect(
        hasDurableAgentInterruptCheckpoint(threadId, cfg, {
          ...identity,
          checkpointNamespace: createCheckpointNamespace('owner', 'other-tenant'),
        }),
      ).resolves.toBe(false);
      await expect(
        hasDurableAgentInterruptCheckpoint(threadId, cfg, {
          ...identity,
          checkpointNamespace: `${namespace}replacement`,
        }),
      ).resolves.toBe(false);
      await expect(hasDurableAgentInterruptCheckpoint('other-thread', cfg, identity)).resolves.toBe(
        false,
      );
      await expect(
        hasDurableAgentInterruptCheckpoint(threadId, cfg, {
          ...identity,
          checkpointNs: 'other-graph',
        }),
      ).resolves.toBe(false);

      await mongoose.connection.db!.collection('agent_checkpoint_writes').deleteMany({});
      await expect(hasDurableAgentInterruptCheckpoint(threadId, cfg, identity)).resolves.toBe(
        false,
      );
      await mongoose.connection.db!.collection('agent_checkpoints').deleteMany({});
      await expect(hasDurableAgentInterruptCheckpoint(threadId, cfg, identity)).resolves.toBe(
        false,
      );
    });
  },
);

it('holds the barrier until a secondary has applied the writes it acknowledged', async () => {
  const saver = (await getAgentCheckpointer(cfg))!;
  const checkpoint = emptyCheckpoint();
  const admin = secondary.db('admin');
  const earlier = () =>
    secondary
      .db('active_checkpoints')
      .collection('agent_checkpoint_writes')
      .findOne({ thread_id: threadId, checkpoint_id: checkpoint.id });
  const applying = (mode: 'alwaysOn' | 'off') =>
    admin.command({ configureFailPoint: 'pauseBatchApplicationBeforeCompletion', mode });
  let served = false;
  let barrier: Promise<void>;
  await applying('alwaysOn');
  try {
    await saver.putWrites(config(checkpoint.id), [[INTERRUPT, { id: 'earlier' }]], 'task');
    await saver.put(config(), checkpoint, metadata);
    barrier = awaitSecondary().then(() => {
      served = true;
    });
    /** A majority acknowledgement on its own leaves the earlier rows unreadable. */
    await mongoose.connection
      .db!.collection('replication_barrier')
      .insertOne({}, { writeConcern: { w: 'majority' } });
    await expect(earlier()).resolves.toBeNull();
    expect(served).toBe(false);
  } finally {
    await applying('off');
  }
  await barrier;
  await expect(earlier()).resolves.not.toBeNull();
});

it('parks and resumes a rebuilt approval graph while its secondary has no checkpoint', async () => {
  let effects = 0;
  const build = async () => {
    const State = Annotation.Root({ approved: Annotation<boolean>() });
    return new StateGraph(State)
      .addNode('approval', () => {
        const approved = interrupt({ type: 'tool_approval', tool: 'append_marker' });
        if (approved) effects++;
        return { approved: Boolean(approved) };
      })
      .addEdge(START, 'approval')
      .addEdge('approval', END)
      .compile({ checkpointer: (await getAgentCheckpointer(cfg))! });
  };
  await withReplicationPaused(async () => {
    const graph = await build();
    await graph.invoke({ approved: false }, { ...config(), durability: 'exit' });
    const state = await graph.getState(config());
    const pending = state.tasks.flatMap((task) => task.interrupts ?? []);
    expect(pending).toHaveLength(1);
    expect(effects).toBe(0);
    await expect(
      hasDurableAgentInterruptCheckpoint(threadId, cfg, {
        checkpointNamespace: namespace,
        checkpointId: state.config.configurable!.checkpoint_id,
        interruptId: pending[0].id!,
      }),
    ).resolves.toBe(true);
    expect(
      await secondary
        .db('active_checkpoints')
        .collection('agent_checkpoints')
        .findOne({ thread_id: threadId }),
    ).toBeNull();
    __resetCheckpointerForTests();
    const resumed = await build();
    const result = await resumed.invoke(new Command({ resume: true }), {
      ...config(),
      durability: 'exit',
    });
    expect(result.approved).toBe(true);
    expect(effects).toBe(1);
  });
});

it('preserves owner fencing and connection-preferred history listing', async () => {
  const saver = (await getAgentCheckpointer(cfg))!;
  const checkpoint = emptyCheckpoint();
  const owned = config(checkpoint.id);
  owned.configurable![LIBRECHAT_CHECKPOINT_OWNER_KEY] = checkpointOwnerNamespacePrefix(
    'owner',
    'tenant',
  );
  await saver.putWrites(owned, [[INTERRUPT, { id: 'owned' }]], 'task');
  await saver.put(owned, checkpoint, metadata);
  await withReplicationPaused(async () => {
    const foreign = {
      configurable: {
        ...owned.configurable,
        [LIBRECHAT_CHECKPOINT_OWNER_KEY]: checkpointOwnerNamespacePrefix('owner', 'other-tenant'),
      },
    };
    await expect(saver.getTuple(foreign)).resolves.toBeUndefined();
    await expect(saver.getTuple(owned)).resolves.toMatchObject({
      checkpoint: { id: checkpoint.id },
    });
    reads.length = 0;
    const listed = [];
    for await (const tuple of saver.list(owned)) listed.push(tuple);
    expect(listed).toHaveLength(1);
    expect(reads).toHaveLength(2);
    expect(reads.every((read) => read.address !== primaryAddress)).toBe(true);
  });
});

it('reads exact legacy proofs and their pending writes from the primary', async () => {
  const saver = (await getAgentCheckpointer(cfg))!;
  await withReplicationPaused(async () => {
    const checkpoint = emptyCheckpoint();
    const legacy = {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: 'event-actor/legacy',
        checkpoint_id: checkpoint.id,
      },
    };
    await saver.putWrites(legacy, [[INTERRUPT, { id: 'legacy-approval' }]], 'task');
    await saver.put(legacy, checkpoint, metadata);
    const owned = {
      configurable: {
        ...legacy.configurable,
        [LIBRECHAT_CHECKPOINT_OWNER_KEY]: checkpointOwnerNamespacePrefix('owner', 'tenant'),
        [LIBRECHAT_LEGACY_CHECKPOINT_KEY]: checkpoint.id,
      },
    };
    reads.length = 0;
    await expect(saver.getTuple(owned)).resolves.toMatchObject({
      checkpoint: { id: checkpoint.id },
      pendingWrites: [['task', INTERRUPT, { id: 'legacy-approval' }]],
    });
    expect(reads).toHaveLength(3);
    expect(reads.every((read) => read.address === primaryAddress)).toBe(true);
    await expect(
      saver.getTuple({
        configurable: {
          ...owned.configurable,
          [LIBRECHAT_LEGACY_CHECKPOINT_KEY]: 'wrong-proof',
        },
      }),
    ).resolves.toBeUndefined();
  });
});

it.each([0, 1])(
  'propagates database failure after %i successful tuple reads',
  async (successfulReads) => {
    const saver = (await getAgentCheckpointer(cfg))!;
    const checkpoint = emptyCheckpoint();
    const input = config(checkpoint.id);
    await saver.putWrites(input, [[INTERRUPT, { id: 'outage' }]], 'task');
    await saver.put(config(), checkpoint, metadata);
    await mongoose.connection.db!.admin().command(
      {
        configureFailPoint: 'failCommand',
        mode: { skip: successfulReads },
        data: { failCommands: ['find'], errorCode: 2 },
      },
      { readPreference: 'primary' },
    );
    try {
      await expect(
        hasDurableAgentInterruptCheckpoint(threadId, cfg, {
          checkpointNamespace: namespace,
          checkpointId: checkpoint.id,
          interruptId: 'outage',
        }),
      ).rejects.toThrow();
    } finally {
      await mongoose.connection
        .db!.admin()
        .command({ configureFailPoint: 'failCommand', mode: 'off' }, { readPreference: 'primary' });
    }
  },
);

it('reads checkpoint deletion journal, catalog, and pruning state from the primary while secondary lags', async () => {
  const saver = (await getAgentCheckpointer(cfg))!;
  const ownerPrefix = checkpointOwnerNamespacePrefix('owner', 'tenant');
  const firstCheckpoint = emptyCheckpoint();
  const ownedConfig = config(firstCheckpoint.id);
  ownedConfig.configurable![LIBRECHAT_CHECKPOINT_OWNER_KEY] = ownerPrefix;
  await saver.putWrites(ownedConfig, [[INTERRUPT, { id: 'first' }]], 'task');
  await saver.put(ownedConfig, firstCheckpoint, metadata);

  const deletion = await openCheckpointDeletion('owner', 'tenant', undefined, cfg);
  await deletion.remember([threadId]);

  /** Ensure the secondary holds the journal row before replication pauses. */
  await awaitSecondary();
  expect(
    await secondary.db('active_checkpoints').collection('agent_checkpoint_deletions').findOne({}),
  ).not.toBeNull();

  await withReplicationPaused(async () => {
    reads.length = 0;
    await deletion.cleanup();
    await expect(deletion.acknowledge()).resolves.toBeUndefined();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.address === primaryAddress)).toBe(true);
    /** Secondary still has the deleted journal row, proving primary read avoided the stale hit. */
    expect(
      await secondary.db('active_checkpoints').collection('agent_checkpoint_deletions').findOne({}),
    ).not.toBeNull();

    /** Write fresh records on primary only (invisible to lagging secondary). */
    const freshThread = 'fresh-deletion-thread';
    const freshCheckpoint = emptyCheckpoint();
    const freshRef = {
      threadId: freshThread,
      checkpointNs: 'event-actor/fresh',
      checkpointId: freshCheckpoint.id,
    };
    const freshConfig = {
      configurable: {
        thread_id: freshThread,
        checkpoint_ns: freshRef.checkpointNs,
        checkpoint_id: freshCheckpoint.id,
        [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
        [LIBRECHAT_CHECKPOINT_OWNER_KEY]: ownerPrefix,
      },
    };
    await saver.putWrites(freshConfig, [[INTERRUPT, { id: 'fresh' }]], 'task');
    await saver.put(freshConfig, freshCheckpoint, metadata);
    await mongoose.connection.db!.collection('conversations').insertOne({
      user: 'owner',
      tenantId: 'tenant',
      conversationId: freshThread,
      subagentThread: true,
      agentEventActorCleanup: [freshRef],
    });

    const journal = createCheckpointDeletionJournal();
    const catalog = createCheckpointCatalog();
    const pruning = createActorCheckpointPruning();
    const store = {
      type: 'mongo' as const,
      checkpointCollectionName: 'agent_checkpoints',
      checkpointWritesCollectionName: 'agent_checkpoint_writes',
    };
    const storeConfig = { ...store, ttlSeconds: 3600 };
    const freshTarget = checkpointDeletionTarget(
      { userId: 'owner', tenantId: 'tenant' },
      storeConfig,
      freshThread,
      'v1',
    );
    await journal.remember([freshTarget]);

    expect(
      await secondary
        .db('active_checkpoints')
        .collection('conversations')
        .findOne({ conversationId: freshThread }),
    ).toBeNull();

    reads.length = 0;
    expect(await journal.retained('owner', 'tenant', undefined)).toEqual([freshTarget]);
    expect(await journal.hasPending('owner', 'tenant', undefined)).toBe(true);
    expect(await journal.scan(10)).toEqual([freshTarget]);
    expect(await journal.hasConversation('owner', freshThread)).toBe(true);
    expect(await journal.hasPersistence(freshTarget)).toBe(true);
    expect(await catalog.configurations('owner', 'tenant')).toContainEqual(store);

    const refs = [];
    for await (const ref of catalog.references('owner', 'tenant', [freshThread], store)) {
      refs.push(ref);
    }
    expect(refs.length).toBeGreaterThanOrEqual(1);
    expect(await pruning.pending('owner', 'tenant', freshThread)).toEqual([freshRef]);

    const historical = [];
    for await (const ref of pruning.historical('owner', 'tenant', [freshThread])) {
      historical.push(ref);
    }
    expect(historical).toEqual([freshRef]);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.address === primaryAddress)).toBe(true);
    expect(new Set(reads.map((read) => read.collection))).toEqual(
      new Set([
        'agent_checkpoint_deletions',
        'agent_checkpoint_stores',
        'agent_checkpoints',
        'agent_checkpoint_writes',
        'conversations',
        'messages',
        'toolcalls',
        'sharedlinks',
      ]),
    );

    /** Negative case: a concurrently refreshed primary journal row still blocks acknowledgement. */
    const blocked = await openCheckpointDeletion('owner', 'tenant', undefined, cfg);
    await blocked.remember([freshThread]);
    const refreshed = checkpointDeletionTarget(
      { userId: 'owner', tenantId: 'tenant' },
      storeConfig,
      freshThread,
      'concurrent-newer-version',
    );
    await journal.remember([refreshed]);
    await expect(blocked.acknowledge()).rejects.toThrow(
      'Checkpoint deletion intent is still pending',
    );
  });
});

it('does not fall back to a readable secondary when no primary is available', async () => {
  const saver = (await getAgentCheckpointer(cfg))!;
  const checkpoint = emptyCheckpoint();
  await saver.putWrites(config(checkpoint.id), [[INTERRUPT, { id: 'outage' }]], 'task');
  await saver.put(config(), checkpoint, metadata);
  await awaitSecondary();
  await mongoose.connection
    .db!.admin()
    .command({ replSetStepDown: 60, force: true }, { readPreference: 'primary' });
  expect(
    await secondary
      .db('active_checkpoints')
      .collection('agent_checkpoints')
      .findOne({ thread_id: threadId }),
  ).not.toBeNull();
  await expect(saver.getTuple(config(checkpoint.id))).rejects.toThrow();
  await expect(
    hasDurableAgentInterruptCheckpoint(threadId, cfg, {
      checkpointNamespace: namespace,
      checkpointId: checkpoint.id,
      interruptId: 'outage',
    }),
  ).resolves.toBe(false);
});
