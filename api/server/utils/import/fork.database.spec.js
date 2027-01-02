const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants, ContentTypes, EModelEndpoint, ForkOptions } = require('librechat-data-provider');
const {
  assertModelBoundContent,
  createSessionHandoff,
  providerBlockFields,
  orderHistory,
  loadForegroundResponseHistory,
  extractDiscoveredToolsFromHistory,
  isContentFilterError,
} = require('@librechat/api');
const { formatAgentMessages, formatMessage } = require('@librechat/agents');
const {
  createModels,
  createMethods,
  createHandoffStore,
  runAsSystem,
  tenantStorage,
} = require('@librechat/data-schemas');

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({ interfaceConfig: {} }),
  getEndpointsConfig: jest.fn().mockResolvedValue({ openAI: { userProvide: false } }),
}));

jest.mock('~/server/controllers/ModelController', () => ({
  getModelsConfig: jest.fn().mockResolvedValue({ openAI: ['gpt-4o'] }),
}));

createModels(mongoose);
const {
  forkConversation,
  readForkTranscript,
  duplicateConversation,
  forkSharedConversation,
  forkConversationWithAnchor,
  cloneMessagesWithTimestamps,
} = require('./fork');
const { createImportBatchBuilder } = require('./importBatchBuilder');

const owner = 'fork-owner';
const tenantId = 'fork-tenant';
const conversationId = 'source-conversation';

const screenshot = {
  file_id: 'screenshot-1',
  filename: 'screenshot.png',
  filepath: '/images/screenshot.png',
  type: 'image/png',
};
const chart = {
  file_id: 'chart-1',
  filename: 'chart.png',
  filepath: '/images/chart.png',
  type: 'image/png',
  toolCallId: 'call-1',
};

/** One branch: a question with a screenshot, an answer with a code output, a follow-up, and a
 *  failed answer; plus a sibling branch off the first question that the direct path skips. */
const sourceMessages = [
  {
    messageId: 'user-1',
    parentMessageId: Constants.NO_PARENT,
    text: 'What does this screenshot show?',
    isCreatedByUser: true,
    files: [screenshot],
    tokenCount: 1500,
  },
  {
    messageId: 'assistant-1',
    parentMessageId: 'user-1',
    text: 'A chart of weekly sales.',
    isCreatedByUser: false,
    content: [
      { type: 'text', text: 'A chart of weekly sales.' },
      {
        type: 'steer',
        steer: 'Use this screenshot instead',
        steerId: 'steer-1',
        files: [screenshot],
      },
    ],
    attachments: [chart],
    tokenCount: 12,
  },
  {
    messageId: 'user-2',
    parentMessageId: 'assistant-1',
    text: 'Plot it again in blue.',
    isCreatedByUser: true,
    tokenCount: 8,
  },
  {
    messageId: 'assistant-2',
    parentMessageId: 'user-2',
    text: 'Error uploading code environment file: 429',
    isCreatedByUser: false,
    error: true,
  },
  {
    messageId: 'assistant-sibling',
    parentMessageId: 'user-1',
    text: 'An alternate answer.',
    isCreatedByUser: false,
  },
];

async function seedSourceConversation() {
  await runAsSystem(async () => {
    await mongoose.models.Conversation.create({
      conversationId,
      user: owner,
      tenantId,
      title: 'Screenshots',
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
      files: [screenshot.file_id, chart.file_id],
    });
    await mongoose.models.Message.insertMany(
      sourceMessages.map((message, index) => ({
        ...message,
        conversationId,
        user: owner,
        tenantId,
        sender: message.isCreatedByUser ? 'User' : 'GPT-4o',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
      })),
    );
  });
}

function fork(options) {
  return tenantStorage.run({ tenantId, userId: owner }, () =>
    forkConversation({
      requestUserId: owner,
      originalConvoId: conversationId,
      targetMessageId: 'assistant-2',
      option: ForkOptions.DIRECT_PATH,
      records: true,
      ...options,
    }),
  );
}

function readPersisted(forkedConversationId, hidden = '') {
  return runAsSystem(async () => ({
    conversation: await mongoose.models.Conversation.findOne({
      conversationId: forkedConversationId,
    })
      .select(hidden)
      .lean(),
    messages: await mongoose.models.Message.find({ conversationId: forkedConversationId })
      .sort({ createdAt: 1 })
      .lean(),
  }));
}

describe('forkConversation with excludeFiles (database)', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    await seedSourceConversation();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('returns the persisted ID of the exact direct-path anchor for internal callers', async () => {
    const result = await tenantStorage.run({ tenantId, userId: owner }, () =>
      forkConversationWithAnchor({
        requestUserId: owner,
        originalConvoId: conversationId,
        targetMessageId: 'assistant-1',
        option: ForkOptions.DIRECT_PATH,
        excludeFiles: true,
      }),
    );
    expect(result.status).toBe('copied');
    const persisted = await readPersisted(result.conversationId);
    const [question, answer] = persisted.messages;
    expect(persisted.messages).toHaveLength(2);
    expect(answer.text).toBe('A chart of weekly sales.');
    expect(answer.messageId).not.toBe('assistant-1');
    expect(answer.parentMessageId).toBe(question.messageId);
    expect(answer.attachments ?? []).toEqual([]);
    expect(result.anchor).toEqual({ sourceMessageId: 'assistant-1', messageId: answer.messageId });
  });

  it('keeps the original messages visible and the same model history in forks and duplicates', async () => {
    await runAsSystem(() =>
      mongoose.models.Message.updateOne(
        { conversationId, messageId: 'assistant-1' },
        { $set: providerBlockFields({ intervention: 'input' }) },
      ),
    );
    const copies = [
      await fork(),
      await tenantStorage.run({ tenantId, userId: owner }, () =>
        duplicateConversation({ userId: owner, conversationId }),
      ),
    ];
    for (const { conversation } of copies) {
      const rows = await runAsSystem(() =>
        mongoose.models.Message.find({ conversationId: conversation.conversationId })
          .select('+providerBlock')
          .lean(),
      );
      const head = rows.find((row) => row.text === sourceMessages[2].text);
      const branch = { messages: rows, parentMessageId: head.messageId };
      expect(orderHistory(branch).map((row) => row.text)).toEqual(
        sourceMessages.slice(0, 3).map((row) => row.text),
      );
      expect(orderHistory({ ...branch, purpose: 'prompt' })).toEqual([head]);
    }
  });

  it('remaps caller tool origins in native copies and keeps outside imports from setting stops or origins', async () => {
    const toolConvoId = 'caller-tool-conversation';
    const call = {
      id: 'call-1',
      name: 'lookup',
      args: '{"q":"a"}',
      type: ContentTypes.TOOL_CALL,
      clientToolCall: true,
    };
    const toolRows = [
      {
        messageId: 'u0',
        parentMessageId: Constants.NO_PARENT,
        text: 'earlier question',
        isCreatedByUser: true,
        isUserSubmitted: true,
        sender: 'User',
        metadata: { responseInputRole: 'user' },
      },
      {
        messageId: 'a0',
        parentMessageId: 'u0',
        text: 'earlier answer',
        isCreatedByUser: false,
        isUserSubmitted: false,
        sender: 'Agent',
      },
      {
        messageId: 'u1',
        parentMessageId: 'a0',
        text: 'stopped question',
        isCreatedByUser: true,
        isUserSubmitted: true,
        sender: 'User',
        metadata: { responseInputRole: 'user' },
      },
      {
        messageId: 'r1',
        parentMessageId: 'u1',
        text: '',
        isCreatedByUser: false,
        isUserSubmitted: false,
        sender: 'Agent',
        content: [
          { type: ContentTypes.TEXT, text: 'Looking up' },
          { type: ContentTypes.TOOL_CALL, tool_call: call },
        ],
        metadata: {
          responseReceipt: {
            outputLayout: [
              { id: 'fc-1', type: 'function_call', callId: 'call-1', pendingClientTool: true },
            ],
            status: 'completed',
            error: null,
            background: false,
            previousResponseId: null,
            createdAt: 1,
            completedAt: 2,
          },
        },
      },
      {
        messageId: 't1',
        parentMessageId: 'r1',
        text: '',
        isCreatedByUser: false,
        isUserSubmitted: true,
        sender: 'Agent',
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              ...call,
              clientToolCall: true,
              output: 'tool result',
              runStepStatus: 'completed',
            },
          },
        ],
        metadata: {
          responseInputRole: 'assistant',
          responseClientToolOrigin: { responseId: 'r1', callIds: ['call-1'] },
        },
      },
      {
        messageId: 'r2',
        parentMessageId: 't1',
        text: 'Unavailable',
        isCreatedByUser: false,
        isUserSubmitted: false,
        sender: 'Agent',
        providerBlock: 'input',
      },
    ];
    await runAsSystem(async () => {
      await mongoose.models.Conversation.create({
        conversationId: toolConvoId,
        user: owner,
        tenantId,
        title: 'Caller Tool Chat',
        endpoint: EModelEndpoint.agents,
        model: 'agent-1',
      });
      await mongoose.models.Message.insertMany(
        toolRows.map((row, index) => ({
          ...row,
          conversationId: toolConvoId,
          user: owner,
          tenantId,
          endpoint: EModelEndpoint.agents,
          model: 'agent-1',
          createdAt: new Date(Date.UTC(2026, 0, 2, 0, index)),
        })),
      );
    });
    const dbMethods = createMethods(mongoose);
    const createdShare = await tenantStorage.run({ tenantId, userId: owner }, () =>
      dbMethods.createSharedLink(owner, toolConvoId, 'r2'),
    );
    const copies = [
      await tenantStorage.run({ tenantId, userId: owner }, () =>
        forkConversation({
          requestUserId: owner,
          originalConvoId: toolConvoId,
          targetMessageId: 'r2',
          option: ForkOptions.DIRECT_PATH,
          records: true,
        }),
      ),
      await tenantStorage.run({ tenantId, userId: owner }, () =>
        duplicateConversation({ userId: owner, conversationId: toolConvoId }),
      ),
      await tenantStorage.run({ tenantId, userId: owner }, () =>
        forkSharedConversation({
          shareId: createdShare.shareId,
          requestUserId: owner,
          userRole: 'USER',
          userTenantId: tenantId,
          loadSnapshot: (options) =>
            dbMethods.getSharedForkSnapshot(createdShare.shareId, undefined, options),
        }),
      ),
    ];

    for (const [index, { conversation }] of copies.entries()) {
      const rows = await runAsSystem(() =>
        mongoose.models.Message.find({ conversationId: conversation.conversationId })
          .select('+providerBlock')
          .sort({ createdAt: 1 })
          .lean(),
      );
      const r1Copy = rows.find(
        (row) => !row.isCreatedByUser && !row.isUserSubmitted && row.text === '',
      );
      const t1Copy = rows.find((row) => !row.isCreatedByUser && row.isUserSubmitted);
      const r2Copy = rows.find((row) => row.text === 'Unavailable');
      expect(t1Copy.metadata?.responseClientToolOrigin).toEqual({
        responseId: r1Copy.messageId,
        callIds: ['call-1'],
      });
      expect(r1Copy.messageId).not.toBe('r1');
      expect(
        orderHistory({ purpose: 'prompt', messages: rows, parentMessageId: r2Copy.messageId }).map(
          (row) => row.text,
        ),
      ).toEqual(['earlier question', 'earlier answer']);
      if (index < 2) {
        const apiHistory = await tenantStorage.run({ tenantId, userId: owner }, () =>
          loadForegroundResponseHistory(
            {
              conversationId: conversation.conversationId,
              userId: owner,
              previousResponseId: r2Copy.messageId,
              ownBranch: true,
            },
            { getMessages: dbMethods.getMessages },
          ),
        );
        expect(apiHistory.map((row) => row.text)).toEqual(['earlier question', 'earlier answer']);
      }
    }

    const partialFork = await tenantStorage.run({ tenantId, userId: owner }, () =>
      forkConversation({
        requestUserId: owner,
        originalConvoId: toolConvoId,
        targetMessageId: 't1',
        latestMessageId: 'r2',
        splitAtTarget: true,
        option: ForkOptions.DIRECT_PATH,
        records: true,
      }),
    );
    const partialRows = await runAsSystem(() =>
      mongoose.models.Message.find({ conversationId: partialFork.conversation.conversationId })
        .sort({ createdAt: 1 })
        .lean(),
    );
    expect(partialRows[0].metadata?.responseClientToolOrigin).toBeUndefined();

    const imported = await tenantStorage.run({ tenantId, userId: owner }, async () => {
      const builder = createImportBatchBuilder(owner);
      builder.startConversation(EModelEndpoint.agents);
      cloneMessagesWithTimestamps(toolRows, builder);
      const result = builder.finishConversation('Imported', new Date());
      await builder.saveBatch();
      return result.conversation.conversationId;
    });
    const importedRows = await runAsSystem(() =>
      mongoose.models.Message.find({ conversationId: imported })
        .select('+providerBlock')
        .sort({ createdAt: 1 })
        .lean(),
    );
    expect(importedRows.every((row) => row.providerBlock == null)).toBe(true);
    expect(importedRows.every((row) => row.metadata?.responseClientToolOrigin == null)).toBe(true);
  });

  it('leaves what the model was told with the original chat', async () => {
    const told = [{ key: 'memory', value: 'Private memory.', sources: ['one'] }];
    await runAsSystem(async () => {
      await mongoose.models.Conversation.updateOne(
        { conversationId },
        { $set: { contextAnchor: told } },
      );
      await mongoose.models.Message.updateMany(
        { conversationId },
        { $set: { contextAnchor: told, contextUpdates: told } },
      );
    });
    expect(JSON.stringify(await readPersisted(conversationId, '+contextAnchor'))).toContain(
      'Private memory.',
    );
    const copies = await Promise.all([
      fork(),
      tenantStorage.run({ tenantId, userId: owner }, () =>
        duplicateConversation({ userId: owner, conversationId }),
      ),
    ]);
    for (const { conversation } of copies) {
      const copy = await runAsSystem(() =>
        Promise.all(
          ['Conversation', 'Message'].map((name) =>
            mongoose.models[name].collection
              .find({ conversationId: conversation.conversationId })
              .toArray(),
          ),
        ),
      );
      expect(copy[1].length).toBeGreaterThan(0);
      expect(JSON.stringify(copy)).not.toContain('Private memory.');
    }
    /** An export is made from what the app reads of a chat. */
    const { getConvo, getMessages } = createMethods(mongoose);
    const read = await tenantStorage.run({ tenantId, userId: owner }, () =>
      Promise.all([getConvo(owner, conversationId), getMessages({ user: owner, conversationId })]),
    );
    expect(read[1].length).toBeGreaterThan(0);
    expect(JSON.stringify(read)).not.toContain('Private memory.');
  });

  it('leaves the remote agent’s context with the original chat', async () => {
    const contextMeta = { calibrationRatio: 1.2, a2a: { runtimeId: 'travel', contextId: 'ctx-1' } };
    await runAsSystem(() =>
      mongoose.models.Message.updateOne({ messageId: 'assistant-1' }, { $set: { contextMeta } }),
    );
    const copies = await Promise.all([
      fork(),
      tenantStorage.run({ tenantId, userId: owner }, () =>
        duplicateConversation({ userId: owner, conversationId }),
      ),
    ]);
    for (const { conversation } of copies) {
      const { messages } = await readPersisted(conversation.conversationId);
      const copied = messages.find(({ contextMeta: meta }) => meta != null);
      expect(copied.contextMeta).toEqual({ calibrationRatio: 1.2 });
    }
    const source = await readPersisted(conversationId);
    expect(JSON.stringify(source.messages)).toContain('ctx-1');
  });

  it('records one exact native fork across concurrent handoff copies and replay', async () => {
    const scope = { tenantId, userId: owner };
    const store = await createHandoffStore(mongoose.connection.db);
    const handoff = createSessionHandoff({
      store,
      authorize: async () => ({}),
      fork: forkConversationWithAnchor,
      logger: { error: jest.fn() },
    });
    await tenantStorage.run(scope, async () => {
      const input = 'Continue from this answer';
      const transcript = await readForkTranscript({
        requestUserId: owner,
        originalConvoId: conversationId,
        targetMessageId: 'assistant-1',
        expectedLineage: ['user-1', 'assistant-1'],
        sourceTenantId: tenantId,
      });
      const { id } = await handoff.issue(scope, {
        selection: {
          conversationId,
          anchor: 'assistant-1',
          lineage: ['user-1', 'assistant-1'],
          transcript: transcript.digest,
        },
        input,
        targetAgent: 'target-agent',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const results = await Promise.all([
        handoff.copy(scope, id, input),
        handoff.copy(scope, id, input),
      ]);
      const result = await handoff.copy(scope, id, input);
      expect(result.status).toBe('copied');
      expect(results).toContainEqual(result);
      const { fact } = result;
      const persisted = await readPersisted(fact.conversationId);
      expect(persisted.messages).toHaveLength(2);
      expect(fact.anchor).toEqual({
        sourceMessageId: 'assistant-1',
        messageId: persisted.messages[1].messageId,
      });
      expect(await mongoose.models.Conversation.countDocuments({ user: owner })).toBe(2);
    });
  });

  it('forks handoff history without carrying tool discoveries or source execution state', async () => {
    const scope = { tenantId, userId: owner };
    const tool = 'deferred_tool';
    const search = 'tool_search';
    const storedTool = {
      type: 'tool_call',
      tool_call: {
        id: 'discovery',
        name: search,
        args: '{}',
        output: JSON.stringify({ tools: [{ name: tool }] }),
      },
    };
    const format = (rows) =>
      formatAgentMessages(
        rows.map((message) => formatMessage({ message })),
        {},
        new Set([search]),
      ).messages;
    const runtime = () =>
      runAsSystem(() =>
        mongoose.models.Conversation.collection.findOne(
          { user: owner, tenantId, conversationId: { $ne: conversationId } },
          { projection: { agentEventBinding: 1, codeRunGrant: 1, subagentThreadLease: 1 } },
        ),
      );
    await runAsSystem(async () => {
      await mongoose.models.Conversation.collection.updateOne(
        { conversationId, user: owner, tenantId },
        {
          $set: {
            agent_id: 'source-agent',
            codeApprovalMode: 'auto',
            codeRunGrant: { token: 'fixture-token', fingerprint: 'fixture-fingerprint' },
            subagentThreadLease: { token: 'source-lease', taskId: 'source-task' },
            toolApprovalAllows: [tool],
            agentEventBinding: { bindingId: 'binding', sourceKeyId: 'key', actorId: 'actor' },
          },
        },
      );
      await mongoose.models.Message.collection.updateOne(
        { conversationId, user: owner, tenantId, messageId: 'assistant-1' },
        {
          $set: {
            content: [
              storedTool,
              { type: 'text', text: 'A chart of weekly sales.', tool_call_ids: ['discovery'] },
              { type: 'text', text: { value: 'The total is visible.', annotations: [chart] } },
            ],
            manualSkills: ['source-skill'],
            alwaysAppliedSkills: ['source-skill'],
            unfinished: true,
          },
        },
      );
    });
    const source = await readPersisted(conversationId);
    expect(extractDiscoveredToolsFromHistory(format(source.messages.slice(0, 2)))).toEqual(
      new Set([tool]),
    );

    const store = await createHandoffStore(mongoose.connection.db);
    const handoff = createSessionHandoff({
      store,
      authorize: async () => ({}),
      fork: forkConversationWithAnchor,
      logger: { error: jest.fn() },
    });
    const result = await tenantStorage.run(scope, async () => {
      const input = 'Continue from this answer';
      const transcript = await readForkTranscript({
        requestUserId: owner,
        originalConvoId: conversationId,
        targetMessageId: 'assistant-1',
        expectedLineage: ['user-1', 'assistant-1'],
        sourceTenantId: tenantId,
      });
      const { id } = await handoff.issue(scope, {
        selection: {
          conversationId,
          anchor: 'assistant-1',
          lineage: ['user-1', 'assistant-1'],
          transcript: transcript.digest,
        },
        targetAgent: 'target-agent',
        input,
        expiresAt: new Date(Date.now() + 60_000),
      });
      return handoff.copy(scope, id, input);
    });
    expect(result.status).toBe('copied');
    const copy = await readPersisted(result.fact.conversationId);
    const [question, answer] = copy.messages;
    expect(answer.parentMessageId).toBe(question.messageId);
    expect(answer.messageId).toBe(result.fact.anchor.messageId);
    expect(answer.content).toEqual([
      { type: 'text', text: 'A chart of weekly sales.' },
      { type: 'text', text: 'The total is visible.' },
    ]);
    expect(answer.attachments ?? []).toEqual([]);
    expect(question.files ?? []).toEqual([]);
    expect(answer.manualSkills ?? []).toEqual([]);
    expect(answer.alwaysAppliedSkills ?? []).toEqual([]);
    expect(answer.unfinished).toBe(false);
    expect(extractDiscoveredToolsFromHistory(format(copy.messages))).toEqual(new Set());
    expect(copy.conversation.agent_id).toBeUndefined();
    expect(copy.conversation.toolApprovalAllows).toBeUndefined();
    expect(copy.conversation.codeApprovalMode).toBeUndefined();
    expect(await runtime()).toEqual({ _id: copy.conversation._id });
    expect(copy.conversation.lastResponseAt).toBeUndefined();
    expect((await readPersisted(conversationId)).messages).toEqual(source.messages);
  });

  it.each([
    ['imported', { isUserSubmitted: true }, ['content_part']],
    [
      'edited',
      { userSubmittedPaths: ['/content/0/tool_call', '/content/1/text'] },
      ['content_part'],
    ],
    [
      'field-attributed',
      { userSubmittedMessageFieldPaths: [{ path: '/content/1/text', field: 'answer' }] },
      ['answer'],
    ],
  ])(
    'inspects %s assistant text after a handoff projection and after reload',
    async (_, markers, fields) => {
      const selection = {
        requestUserId: owner,
        originalConvoId: conversationId,
        targetMessageId: 'assistant-1',
        expectedLineage: ['user-1', 'assistant-1'],
        sourceTenantId: tenantId,
      };
      const filters = {
        messages: {
          pii: {
            fields,
            starterPatterns: [],
            customPatterns: [{ id: 'fixture', label: 'Credential', regex: 'PRIVATE-SENTINEL' }],
          },
        },
      };
      const { Message, Conversation } = mongoose.models;
      const filter = { conversationId, user: owner, tenantId, messageId: 'assistant-1' };
      await runAsSystem(() =>
        Message.collection.updateOne(filter, {
          $unset: { text: '' },
          $set: {
            content: [
              { type: 'tool_call', tool_call: { name: 'dropped' } },
              { type: 'text', text: { value: 'PRIVATE-SENTINEL' } },
            ],
          },
        }),
      );
      const scoped = (fn) => tenantStorage.run({ tenantId, userId: owner }, fn);
      const preview = await scoped(() => readForkTranscript(selection));
      expect(preview.messages.at(-1)).toEqual({
        messageId: 'assistant-1',
        sender: 'GPT-4o',
        isCreatedByUser: false,
        text: '',
        parts: ['PRIVATE-SENTINEL'],
      });
      await runAsSystem(() => Message.collection.updateOne(filter, { $set: markers }));
      const copy = (digest, filters) =>
        scoped(() =>
          forkConversationWithAnchor({
            ...selection,
            expectedTranscript: digest,
            transcriptOnly: true,
            excludeFiles: true,
            filters,
          }),
        );
      await expect(copy(preview.digest)).resolves.toEqual({ status: 'anchor_not_selected' });
      const pinned = await scoped(() => readForkTranscript(selection));
      const source = await readPersisted(conversationId);
      const check = (row) => assertModelBoundContent({ filters, storedMessages: [row] });
      expect(() => check(source.messages[1])).toThrow();
      await expect(copy(pinned.digest, filters).catch(isContentFilterError)).resolves.toBe(true);
      expect(await scoped(() => Conversation.countDocuments({ user: owner }))).toBe(1);
      const result = await copy(pinned.digest);
      expect(result.status).toBe('copied');
      const stored = (await readPersisted(result.conversationId)).messages[1];
      expect(stored.text).toBe('');
      if (markers.isUserSubmitted) expect(stored.isUserSubmitted).toBe(true);
      if (markers.userSubmittedPaths)
        expect(stored.userSubmittedPaths).toEqual(['/content/0/text']);
      if (markers.userSubmittedMessageFieldPaths) {
        expect(stored.userSubmittedMessageFieldPaths).toEqual([
          { path: '/content/0/text', field: 'answer' },
        ]);
      }
      expect(() => check(stored)).toThrow();
    },
  );

  it.each([true, false])(
    'caps source conversation and row deadlines in default retention (temporary=%s)',
    async (isTemporary) => {
      const deadline = new Date(Date.now() + 3_600_000);
      const earlier = new Date(deadline.getTime() - 60_000);
      const scope = { tenantId, userId: owner };
      await runAsSystem(async () => {
        const { Message, Conversation } = mongoose.models;
        await Conversation.collection.updateOne(
          { conversationId, user: owner, tenantId },
          { $set: { isTemporary, expiredAt: deadline } },
        );
        await Message.collection.updateOne(
          { conversationId, user: owner, tenantId, messageId: 'assistant-1' },
          { $set: { isTemporary: true, expiredAt: earlier } },
        );
      });
      const result = await tenantStorage.run(scope, async () => {
        const selection = {
          requestUserId: owner,
          originalConvoId: conversationId,
          targetMessageId: 'assistant-1',
          expectedLineage: ['user-1', 'assistant-1'],
          sourceTenantId: tenantId,
        };
        const transcript = await readForkTranscript(selection);
        return forkConversationWithAnchor({
          ...selection,
          expectedTranscript: transcript.digest,
          transcriptOnly: true,
          excludeFiles: true,
        });
      });
      expect(result.status).toBe('copied');
      const copy = await readPersisted(result.conversationId);
      expect(copy.conversation).toMatchObject({ isTemporary, expiredAt: deadline });
      expect(copy.messages[0].expiredAt).toEqual(deadline);
      expect(copy.messages[0].isTemporary).toBe(isTemporary);
      expect(copy.messages[1]).toMatchObject({ isTemporary: true, expiredAt: earlier });
    },
  );

  it.each([true, false])('keeps a copy as temporary as its source (temporary=%s)', async (kept) => {
    const expiredAt = kept ? new Date(Date.now() + 3_600_000) : null;
    await runAsSystem(() =>
      mongoose.models.Conversation.updateOne(
        { conversationId, user: owner, tenantId },
        { $set: { isTemporary: kept, expiredAt } },
      ),
    );
    const { conversation } = await fork();
    expect(conversation.isTemporary === true).toBe(kept);
    const persisted = await readPersisted(conversation.conversationId);
    expect(persisted.conversation.isTemporary === true).toBe(kept);
    expect(persisted.conversation.expiredAt ?? null).toEqual(expiredAt);
  });

  it('copies the visible branch with no uploads, code outputs or conversation file list', async () => {
    const result = await fork({ excludeFiles: true });
    const persisted = await readPersisted(result.conversation.conversationId);

    expect(persisted.conversation.conversationId).not.toBe(conversationId);
    expect(persisted.conversation.files ?? []).toEqual([]);
    expect(persisted.messages.map((message) => message.text)).toEqual([
      'What does this screenshot show?',
      'A chart of weekly sales.',
      'Plot it again in blue.',
      'Error uploading code environment file: 429',
    ]);
    for (const message of persisted.messages) {
      expect(message.files ?? []).toEqual([]);
      expect(message.attachments ?? []).toEqual([]);
    }
    expect(persisted.messages[1].content).toEqual([
      { type: 'text', text: 'A chart of weekly sales.' },
      { type: 'steer', steer: 'Use this screenshot instead', steerId: 'steer-1' },
    ]);

    const [question, answer, followUp, failure] = persisted.messages;
    expect(question.parentMessageId).toBe(Constants.NO_PARENT);
    expect(answer.parentMessageId).toBe(question.messageId);
    expect(followUp.parentMessageId).toBe(answer.messageId);
    expect(failure.parentMessageId).toBe(followUp.messageId);
    /** A count that covered dropped uploads or steered files goes with them; text-only turns
     *  keep theirs. */
    expect(question.tokenCount).toBeUndefined();
    expect(answer.tokenCount).toBeUndefined();
    expect(followUp.tokenCount).toBe(8);
  });

  it('keeps the original conversation and its files intact', async () => {
    await fork({ excludeFiles: true });
    const original = await readPersisted(conversationId);

    expect(original.conversation.files).toEqual([screenshot.file_id, chart.file_id]);
    expect(original.messages).toHaveLength(sourceMessages.length);
    const byId = new Map(original.messages.map((message) => [message.messageId, message]));
    expect(byId.get('user-1').files).toEqual([screenshot]);
    expect(byId.get('assistant-1').attachments).toEqual([chart]);
  });

  it('still copies files when the option is off', async () => {
    const result = await fork({});
    const persisted = await readPersisted(result.conversation.conversationId);

    expect(persisted.conversation.files).toEqual([screenshot.file_id, chart.file_id]);
    expect(persisted.messages[0].files).toEqual([screenshot]);
    expect(persisted.messages[1].attachments).toEqual([chart]);
  });
});
