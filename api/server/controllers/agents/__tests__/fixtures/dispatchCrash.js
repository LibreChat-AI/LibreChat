const { Writable } = require('node:stream');
const { MongoClient } = require('mongodb');
const { createAgentDispatchReceipts } = require('@librechat/data-schemas');
const {
  GenerationJobManager,
  InMemoryJobStore,
  InMemoryEventTransport,
  createLocalAgentRunTransport,
  executeAgentRun,
} = require('@librechat/api');

// The parent kills this isolated host at a precise fence while its persistent store stays up.
process.once('message', async ({ uri, limits, principal, envelope, ticket, phase }) => {
  try {
    const client = await MongoClient.connect(uri);
    const receipts = createAgentDispatchReceipts(client.db('local_dispatch'));
    const transport = createLocalAgentRunTransport({
      ...limits,
      receipts,
      authorityReady: async () => true,
    });
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      cleanupOnComplete: false,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
    });
    GenerationJobManager.initialize();
    const waitForCrash = () => {
      process.send({ phase });
      return new Promise(() => {});
    };
    const dispatch = transport.bind(envelope, principal, ticket);
    await dispatch.run(new Writable({ write: (_chunk, _enc, done) => done() }), (ctx) =>
      executeAgentRun({
        ...ctx.lifecycle,
        envelope,
        conversationId: 'crash-fixture',
        connection: ctx.connection,
        isPrincipalActive: async () => true,
        onEnrolled: phase === 'admitted' ? waitForCrash : undefined,
        execute: waitForCrash,
      }),
    );
    process.send({ error: 'Crash fixture finished before fence' });
  } catch {
    process.send({ error: 'Crash fixture failed before fence' });
  }
});
