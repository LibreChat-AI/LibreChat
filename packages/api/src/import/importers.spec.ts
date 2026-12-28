import { conversationImportsSchema, EModelEndpoint, openAISettings } from 'librechat-data-provider';
import { createImportDefaults, resolveLibreChatImportTarget } from '~/conversations/defaults';
import { createConversationImporters, normalizeLibreChatMessages } from './importers';
import { isConversationImportError } from '~/conversations/import';
import { getPrecomputedImportDigest, parse } from './json';

function makeDefaults(
  endpoints: Record<string, unknown> | null,
  models: Record<string, string[]> | null = {},
) {
  return createImportDefaults({
    getEndpointsConfig: async () => endpoints as never,
    getModelsConfig: async () => models as never,
    getTenantId: () => undefined,
  });
}

describe('getImporter and normalizeLibreChatMessages error contracts', () => {
  const { getImporter } = createConversationImporters({
    createImportBatchBuilder: () => {
      throw new Error('unused');
    },
    resolveImportEndpoint: async ({ preferredEndpoint }) => ({
      endpoint: preferredEndpoint,
      model: 'gpt-4o',
    }),
    importLibreChatConvo: async () => {},
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });

  it.each([
    ['unknown JSON object', { hello: 'world', items: [1, 2, 3] }],
    ['unknown array format', [{ id: '1', chat: { history: {} } }]],
    ['JSON primitive null', null],
    ['JSON primitive string', 'not-an-export'],
    ['JSON primitive number', 42],
    ['LibreChat with non-array messages', { conversationId: 'c1', messages: 'invalid' }],
    ['LibreChat with non-string conversationId', { conversationId: { id: 1 }, messages: [] }],
  ])('throws 400 ConversationImportError for %s', (_label, payload) => {
    try {
      getImporter(payload);
      throw new Error('Expected getImporter to throw');
    } catch (error) {
      expect(isConversationImportError(error)).toBe(true);
      expect(error).toMatchObject({ statusCode: 400, message: 'Unsupported import type' });
    }
  });

  it('rejects non-array or non-object message rows with 400 ConversationImportError', () => {
    for (const bad of ['bad', [null], ['text'], [123]]) {
      try {
        normalizeLibreChatMessages(bad);
        throw new Error('Expected normalizeLibreChatMessages to throw');
      } catch (error) {
        expect(isConversationImportError(error)).toBe(true);
        expect(error).toMatchObject({ statusCode: 400 });
      }
    }
  });
});

describe('resolveLibreChatImportTarget', () => {
  it('keeps a known endpoint and replaces an unknown model with a configured model', async () => {
    const { resolveImportEndpoint } = makeDefaults(
      { [EModelEndpoint.agents]: {}, [EModelEndpoint.openAI]: {} },
      { [EModelEndpoint.openAI]: ['gpt-4o', 'gpt-4o-mini'] },
    );

    const knownModel = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.openAI,
        options: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o-mini' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint,
    });
    expect(knownModel).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: false,
      options: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o-mini' },
    });

    const unknownModel = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.openAI,
        options: { endpoint: EModelEndpoint.openAI, model: 'retired-gpt-3' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint,
    });
    expect(unknownModel).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: false,
      options: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
    });
  });

  it('skips agents when both endpoint and model are unknown and picks a served endpoint with a valid model', async () => {
    const { resolveImportEndpoint } = makeDefaults(
      { [EModelEndpoint.agents]: {}, StandIn: { type: 'custom' } },
      { StandIn: ['standin-1'] },
    );

    const target = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'nonexistent_provider',
        options: {
          endpoint: 'nonexistent_provider',
          endpointType: 'custom',
          model: 'unknown-model-99',
          temperature: 0.7,
        },
      },
      requestUserId: 'u1',
      resolveImportEndpoint,
    });

    expect(target).toMatchObject({
      endpoint: 'StandIn',
      defaultModel: 'standin-1',
      endpointChanged: true,
      options: {
        endpoint: 'StandIn',
        endpointType: 'custom',
        model: 'standin-1',
        temperature: 0.7,
      },
    });

    const builtIn = makeDefaults(
      { [EModelEndpoint.agents]: {}, [EModelEndpoint.openAI]: { order: 0 } },
      { [EModelEndpoint.openAI]: ['gpt-4o'] },
    );
    const builtInTarget = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'nonexistent_provider',
        options: {
          endpoint: 'nonexistent_provider',
          endpointType: 'custom',
          model: 'unknown-model-99',
        },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: builtIn.resolveImportEndpoint,
    });
    expect(builtInTarget).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: true,
      options: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
    });
    expect(builtInTarget.options).not.toHaveProperty('endpointType');
  });

  it('keeps an agents export only when agents is served and the user can use that agent, otherwise falls back without agent_id', async () => {
    const { resolveImportEndpoint } = makeDefaults(
      { [EModelEndpoint.agents]: {}, StandIn: { type: 'custom' } },
      { StandIn: ['standin-1'] },
    );

    const allowed = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.agents,
        options: { endpoint: EModelEndpoint.agents, agent_id: 'agent_ok', model: 'gpt-4o' },
      },
      requestUserId: 'u1',
      userRole: 'USER',
      resolveImportEndpoint,
      getAllowedAgents: async (_viewer, ids) => new Set(ids.filter((id) => id === 'agent_ok')),
    });
    expect(allowed).toMatchObject({
      endpoint: EModelEndpoint.agents,
      endpointChanged: false,
      options: { endpoint: EModelEndpoint.agents, agent_id: 'agent_ok' },
    });

    const forbidden = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.agents,
        options: {
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_foreign',
          model: 'unknown-model',
        },
      },
      requestUserId: 'u1',
      userRole: 'USER',
      resolveImportEndpoint,
      getAllowedAgents: async () => new Set(),
    });
    expect(forbidden).toMatchObject({
      endpoint: 'StandIn',
      endpointChanged: true,
      options: { endpoint: 'StandIn', model: 'standin-1' },
    });
    expect(forbidden.options).not.toHaveProperty('agent_id');

    const ephemeral = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.agents,
        options: { endpoint: EModelEndpoint.agents, agent_id: 'ephemeral' },
      },
      requestUserId: 'u1',
      userRole: 'USER',
      resolveImportEndpoint,
      getAllowedAgents: async (_viewer, ids) => new Set(ids),
    });
    expect(ephemeral.endpoint).toBe('StandIn');
    expect(ephemeral.options).not.toHaveProperty('agent_id');

    await expect(
      resolveLibreChatImportTarget({
        jsonData: {
          endpoint: EModelEndpoint.agents,
          options: { endpoint: EModelEndpoint.agents, agent_id: 'agent_ok' },
        },
        requestUserId: 'u1',
        userRole: 'USER',
        resolveImportEndpoint,
        getAllowedAgents: async () => {
          throw new Error('db unavailable');
        },
      }),
    ).rejects.toThrow('db unavailable');
  });

  it('handles retired endpoints and deployments with no usable endpoint at all', async () => {
    const withCustom = makeDefaults(
      { [EModelEndpoint.agents]: {}, assistants: {}, StandIn: { type: 'custom' } },
      { StandIn: ['standin-1'] },
    );
    const retired = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'assistants',
        options: { endpoint: 'assistants', assistant_id: 'asst_1', model: 'gpt-4' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: withCustom.resolveImportEndpoint,
    });
    expect(retired).toMatchObject({
      endpoint: 'StandIn',
      endpointChanged: true,
      options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-1' },
    });
    expect(retired.options).not.toHaveProperty('assistant_id');

    const unknownToCustom = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'UnavailableProvider',
        options: { endpoint: 'UnavailableProvider', model: 'unknown-1' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: withCustom.resolveImportEndpoint,
    });
    expect(unknownToCustom).toMatchObject({
      endpoint: 'StandIn',
      endpointChanged: true,
      options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-1' },
    });

    const noneUsable = makeDefaults({ assistants: {}, [EModelEndpoint.openAI]: false }, {});
    const fallback = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'nonexistent_provider',
        options: { endpoint: 'nonexistent_provider', model: 'unknown-model' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: noneUsable.resolveImportEndpoint,
    });
    expect(fallback).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: true,
      options: { endpoint: EModelEndpoint.openAI, model: openAISettings.model.default },
    });

    const agentsOnly = makeDefaults({ [EModelEndpoint.agents]: {} }, {});
    const agentsOnlyFallback = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: EModelEndpoint.agents,
        options: { endpoint: EModelEndpoint.agents, agent_id: 'missing', model: 'unknown-model' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: agentsOnly.resolveImportEndpoint,
      getAllowedAgents: async () => new Set(),
    });
    expect(agentsOnlyFallback.endpoint).toBe(EModelEndpoint.agents);
    expect(agentsOnlyFallback.options.model).toBe(openAISettings.model.default);
    expect(agentsOnlyFallback.options).not.toHaveProperty('agent_id');
  });

  it('keeps a custom endpoint with the same name and validates its model against configured models', async () => {
    const { resolveImportEndpoint } = makeDefaults(
      { [EModelEndpoint.agents]: {}, StandIn: { type: 'custom' } },
      { StandIn: ['standin-1', 'standin-2'] },
    );

    const sameModel = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'StandIn',
        options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-2' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint,
    });
    expect(sameModel).toMatchObject({
      endpoint: 'StandIn',
      endpointChanged: false,
      options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-2' },
    });

    const staleModel = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'StandIn',
        options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-removed' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint,
    });
    expect(staleModel).toMatchObject({
      endpoint: 'StandIn',
      endpointChanged: false,
      options: { endpoint: 'StandIn', endpointType: 'custom', model: 'standin-1' },
    });
  });

  it('does not save an unknown endpoint when endpointsConfig is empty or fails to load', async () => {
    const emptyServed = makeDefaults({}, { [EModelEndpoint.openAI]: ['gpt-4o'] });
    const fromEmpty = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'nonexistent_provider',
        options: { endpoint: 'nonexistent_provider', model: 'unknown-x' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: emptyServed.resolveImportEndpoint,
    });
    expect(fromEmpty).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: true,
      options: { endpoint: EModelEndpoint.openAI, model: openAISettings.model.default },
    });

    const failingServed = createImportDefaults({
      getEndpointsConfig: async () => {
        throw new Error('config unavailable');
      },
      getModelsConfig: async () => ({ [EModelEndpoint.openAI]: ['gpt-4o'] }),
      getTenantId: () => 't1',
    });
    const fromFailure = await resolveLibreChatImportTarget({
      jsonData: {
        endpoint: 'nonexistent_provider',
        options: { endpoint: 'nonexistent_provider', model: 'unknown-x' },
      },
      requestUserId: 'u1',
      resolveImportEndpoint: failingServed.resolveImportEndpoint,
    });
    expect(fromFailure).toMatchObject({
      endpoint: EModelEndpoint.openAI,
      endpointChanged: true,
      options: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
    });
  });

  it('strips invalid message updatedAt values and rejects non-array options.tags with 400', async () => {
    const normalized = normalizeLibreChatMessages([
      {
        messageId: 'm1',
        text: 'hi',
        updatedAt: 'garbage',
      },
      {
        messageId: 'm2',
        text: 'ok',
        updatedAt: { toString: 1, valueOf: 1 },
      },
      {
        messageId: 'm3',
        text: 'valid',
        updatedAt: '2025-01-02T00:00:00.000Z',
      },
    ]);
    expect(normalized[0]).not.toHaveProperty('updatedAt');
    expect(normalized[1]).not.toHaveProperty('updatedAt');
    expect(normalized[2].updatedAt).toBe('2025-01-02T00:00:00.000Z');

    const { getImporter } = createConversationImporters({
      createImportBatchBuilder: () => {
        throw new Error('unused');
      },
      resolveImportEndpoint: async ({ preferredEndpoint }) => ({
        endpoint: preferredEndpoint,
        model: 'gpt-4o',
      }),
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    const badTags = {
      conversationId: 'c1',
      options: { tags: 5 },
      messages: [{ messageId: 'm1', text: 'hi' }],
    };
    const importer = getImporter(badTags);
    await expect(
      importer(badTags, 'u1', () => ({
        conversations: [],
        messages: [],
        startConversation: jest.fn(),
        addUserMessage: jest.fn(),
        addGptMessage: jest.fn(),
        saveMessage: jest.fn(),
        finishConversation: jest.fn(),
        saveBatch: jest.fn(),
      })),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('parses and imports a deep (>maxDepth) export with unknown endpoint, preserving digest, reparenting, and deep updatedAt normalization', async () => {
    const { resolveImportEndpoint } = makeDefaults(
      { [EModelEndpoint.agents]: {}, StandIn: { type: 'custom' } },
      { StandIn: ['standin-1'] },
    );
    const { getImporter } = createConversationImporters({
      createImportBatchBuilder: () => {
        throw new Error('unused');
      },
      resolveImportEndpoint,
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

    const total = 200;
    const parts = [
      '{"conversationId":"deep-parsed","endpoint":"nonexistent_provider","recursive":true,"options":{"endpoint":"nonexistent_provider","model":"unknown-99"},"messages":[',
    ];
    for (let i = 0; i < total; i++) {
      let extra = `,"text":"msg ${i}"`;
      if (i === 100) {
        extra = ',"text":""';
      } else if (i === 101) {
        extra = ',"text":"","files":[{"file_id":"f1"}]';
      } else if (i === 150) {
        extra = ',"text":"msg 150","updatedAt":"garbage"';
      }
      parts.push(
        `{"messageId":"m-${i}","sender":"User","isCreatedByUser":true,"endpoint":"nonexistent_provider"${extra},"children":[`,
      );
    }
    for (let i = 0; i < total; i++) {
      parts.push(']}');
    }
    parts.push(']}');

    const limits = conversationImportsSchema.parse({ maxDepth: 128 });
    const parsed = parse(Buffer.from(parts.join('')), limits) as Record<string, unknown>;
    const digestBefore = getPrecomputedImportDigest(parsed);
    expect(digestBefore).toBeDefined();

    const savedMessages: Record<string, unknown>[] = [];
    const savedConvos: Array<{ options?: Record<string, unknown> }> = [];
    const batch = {
      conversations: savedConvos,
      messages: savedMessages,
      startConversation: jest.fn(),
      addUserMessage: jest.fn(),
      addGptMessage: jest.fn(),
      saveMessage: jest.fn((m: Record<string, unknown>) => savedMessages.push(m)),
      finishConversation: jest.fn(
        (_title?: string, _createdAt?: Date, options?: Record<string, unknown>) =>
          savedConvos.push({ options }),
      ),
      saveBatch: jest.fn(async () => {}),
    };

    await getImporter(parsed)(parsed, 'u1', () => batch, 'USER');

    expect(savedConvos[0].options).toMatchObject({
      endpoint: 'StandIn',
      endpointType: 'custom',
      model: 'standin-1',
    });
    expect(savedMessages).toHaveLength(total - 1);
    expect(savedMessages.every((m) => m.endpoint === 'StandIn')).toBe(true);
    expect(savedMessages.every((m) => m.updatedAt === undefined)).toBe(true);
    expect(savedMessages[100].files).toEqual([{ file_id: 'f1' }]);
    expect(savedMessages[100].parentMessageId).toBe('m-99');
    expect(getPrecomputedImportDigest(parsed)).toBe(digestBefore);

    for (const badRecursive of [
      { conversationId: 'c1', recursive: true, messages: [null] },
      {
        conversationId: 'c2',
        recursive: true,
        messages: [{ messageId: 'm1', text: 'hi', children: [null] }],
      },
      {
        conversationId: 'c3',
        recursive: true,
        messages: [{ messageId: 'm1', text: 'hi', children: 'not-array' }],
      },
    ]) {
      await expect(
        getImporter(badRecursive)(badRecursive, 'u1', () => batch, 'USER'),
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    // Deep (>maxDepth) recursive export with non-array children must also fail with 400
    const deepBadParts = ['{"conversationId":"deep-bad-children","recursive":true,"messages":['];
    for (let i = 0; i < 70; i++) {
      deepBadParts.push(`{"messageId":"m-${i}","text":"msg ${i}","children":[`);
    }
    deepBadParts.push(
      '{"messageId":"m-70","text":"leaf","children":{"messageId":"lost","text":"x"}}',
    );
    for (let i = 0; i < 70; i++) {
      deepBadParts.push(']}');
    }
    deepBadParts.push(']}');
    expect(() => parse(Buffer.from(deepBadParts.join('')), limits)).toThrow(
      /Invalid LibreChat file format/,
    );
  });
});
