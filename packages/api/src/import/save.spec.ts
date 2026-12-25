import { createHash } from 'node:crypto';
import { Constants, EModelEndpoint, conversationImportsSchema } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ImportWriter } from './save';
import type { Archive } from './archive';
import { buildChatGptConversation } from '~/conversations/chatgpt';
import { createWriter } from './save';
import { parse } from './archive';

interface StubBatch {
  importDigest?: string;
  importFence?: () => Promise<void>;
  conversations: Record<string, unknown>[];
  messages: Record<string, unknown>[];
  endpoint?: string;
  startConversation(endpoint: string): void;
  saveMessage(message: Record<string, unknown>): void;
  finishConversation(
    title: string,
    created: Date,
    options: object,
    model: string,
    updated: Date,
  ): void;
  saveBatch(): Promise<void>;
}

function makeBatch(): StubBatch {
  return {
    conversations: [],
    messages: [],
    startConversation(endpoint) {
      this.endpoint = endpoint;
    },
    saveMessage(message) {
      this.messages.push({ ...message, endpoint: message.endpoint ?? this.endpoint });
    },
    finishConversation(title, createdAt, options, defaultModel, updatedAt) {
      const opt = options as { model?: string };
      this.conversations.push({
        title: title || 'Imported Chat',
        createdAt,
        updatedAt,
        endpoint: this.endpoint,
        model: opt.model ?? defaultModel,
      });
    },
    async saveBatch() {},
  };
}

function makeDeps(overrides: Partial<ImportWriter> = {}) {
  const batches: StubBatch[] = [];
  let seq = 0;
  const savedFiles: Array<{ fileName: string; buffer: Buffer }> = [];
  const deletedFiles: string[] = [];

  const deps: ImportWriter = {
    prepareConversationImport: async (_user, _digest, write) => write(async () => {}),
    createImportBatchBuilder: () => {
      const batch = makeBatch();
      batches.push(batch);
      return batch;
    },
    resolveImportDefaultModel: async () => 'fallback-model',
    resolveImportEndpoint: async ({ preferredEndpoint }) => ({
      endpoint: preferredEndpoint,
      model: 'default-model',
    }),
    processConversation: (data, batch, user, model, options) => {
      const built = buildChatGptConversation(data as Record<string, unknown>, {
        requestUserId: user,
        defaultModel: model,
        endpoint: options?.endpoint,
        configuredModels: options?.configuredModels,
        assetNodeIds: options?.assetNodeIds,
        createId: () => `msg-${++seq}`,
      });
      if (!built.messages.length) {
        return built.messageMap;
      }
      batch.startConversation(built.endpoint);
      for (const message of built.messages) {
        batch.saveMessage(message as unknown as Record<string, unknown>);
      }
      batch.finishConversation(
        built.title ?? '',
        built.createdAt,
        built.conversationModel ? { model: built.conversationModel } : {},
        model,
        built.updatedAt,
      );
      return built.messageMap;
    },
    getImporter: () => async () => {},
    determineFileType: async () => ({ mime: 'image/png', ext: 'png' }),
    getFileStrategy: () => 'local',
    getStrategyFunctions: () => ({
      saveBuffer: async ({ fileName, buffer }) => {
        savedFiles.push({ fileName, buffer });
        return `/uploads/${fileName}`;
      },
      deleteFile: async (_req, file) => {
        deletedFiles.push(file.file_id);
      },
    }),
    findImportAttachment: async () => null,
    createFile: async (file) => file,
    claimImportRollback: async () => true,
    deleteFileByFilter: async () => ({}),
    logger: { error: jest.fn() },
    ...overrides,
  };

  return { deps, batches, savedFiles, deletedFiles };
}

function makeArchive(assets: Record<string, Buffer> = {}): Archive {
  const signal = new AbortController().signal;
  return {
    signal,
    async *shards() {},
    asset(id) {
      const buffer = assets[id];
      if (!buffer) {
        return undefined;
      }
      return {
        name: `${id}.dat`,
        size: buffer.length,
        read: async () => buffer,
      };
    },
    async close() {},
  };
}

const baseConfig = {} as AppConfig;
const disabledUploadsConfig = {
  ...baseConfig,
  fileConfig: { endpoints: { openAI: { disabled: true } } },
} as AppConfig;

describe('background import writer endpoint resolution and ChatGPT filtering', () => {
  it('stores ChatGPT conversations on the resolved custom endpoint and filters hidden nodes', async () => {
    const resolveImportEndpoint = jest.fn(async () => ({
      endpoint: 'LiteLLM',
      model: 'custom-chat-model',
      configuredModels: ['custom-chat-model'],
    }));
    const { deps, batches } = makeDeps({ resolveImportEndpoint });
    const write = createWriter(deps, baseConfig, 'user-1', ['image/png'], 'USER');

    const saved = await write(
      {
        format: 'ChatGPT',
        data: {
          title: 'Cluster rollback',
          create_time: 1756000000,
          default_model_slug: 'gpt-5-thinking',
          mapping: {
            root: { message: null, parent: null },
            hidden: {
              parent: 'root',
              message: {
                author: { role: 'user' },
                content: { content_type: 'user_editable_context', user_profile: 'SRE' },
                metadata: { is_visually_hidden_from_conversation: true },
              },
            },
            u1: {
              parent: 'hidden',
              message: {
                author: { role: 'user' },
                content: { content_type: 'text', parts: ['How do I roll back?'] },
                recipient: 'all',
              },
            },
            toolCall: {
              parent: 'u1',
              message: {
                author: { role: 'assistant' },
                content: { content_type: 'code', language: 'python', text: 'search()' },
                recipient: 'python',
              },
            },
            toolResult: {
              parent: 'toolCall',
              message: {
                author: { role: 'tool' },
                content: { content_type: 'execution_output', text: 'ok' },
              },
            },
            a1: {
              parent: 'toolResult',
              message: {
                author: { role: 'assistant' },
                content: { content_type: 'text', parts: ['Run helm rollback.'] },
                recipient: 'all',
              },
            },
          },
        },
      },
      makeArchive(),
    );

    expect(saved).toBe(true);
    expect(resolveImportEndpoint).toHaveBeenCalledWith({
      preferredEndpoint: EModelEndpoint.openAI,
      requestUserId: 'user-1',
      userRole: 'USER',
    });
    expect(batches[0].conversations[0]).toMatchObject({
      endpoint: 'LiteLLM',
      model: 'custom-chat-model',
    });
    expect(batches[0].messages).toHaveLength(2);
    expect(batches[0].messages.every((m) => m.endpoint === 'LiteLLM')).toBe(true);
    expect(batches[0].messages[0].parentMessageId).toBe(Constants.NO_PARENT);
    expect(batches[0].messages[1].parentMessageId).toBe(batches[0].messages[0].messageId);
  });

  it('resolves Claude and Grok endpoints onto the served deployment endpoint', async () => {
    const resolveImportEndpoint = jest.fn(async () => ({
      endpoint: 'my-gateway',
      model: 'gateway-model',
    }));
    const { deps, batches } = makeDeps({ resolveImportEndpoint });
    const write = createWriter(deps, baseConfig, 'user-1', [], 'USER');

    await write(
      {
        format: 'Claude',
        data: {
          name: 'Claude Chat',
          chat_messages: [{ uuid: 'c1', sender: 'human', text: 'Hi Claude' }],
        },
      },
      makeArchive(),
    );
    await write(
      {
        format: 'Grok',
        data: {
          conversation: { title: 'Grok Chat' },
          responses: [{ response: { _id: 'g1', sender: 'human', message: 'Hi Grok' } }],
        },
      },
      makeArchive(),
    );

    expect(batches[0].conversations[0]).toMatchObject({
      endpoint: 'my-gateway',
      model: 'gateway-model',
    });
    expect(batches[0].messages[0].endpoint).toBe('my-gateway');
    expect(batches[1].conversations[0]).toMatchObject({
      endpoint: 'my-gateway',
      model: 'gateway-model',
    });
    expect(batches[1].messages[0].endpoint).toBe('my-gateway');
  });

  it('retains an image-only ChatGPT node when the archive attachment succeeds and prunes it when policy rejects it', async () => {
    const imageOnlyRow = {
      format: 'ChatGPT' as const,
      data: {
        title: 'Screenshot chat',
        create_time: 1756000000,
        mapping: {
          root: { message: null, parent: null },
          imgOnly: {
            parent: 'root',
            message: {
              author: { role: 'user' },
              content: {
                content_type: 'multimodal_text',
                parts: [
                  { content_type: 'image_asset_pointer', asset_pointer: 'file-service://img1' },
                ],
              },
              recipient: 'all',
            },
          },
          reply: {
            parent: 'imgOnly',
            message: {
              author: { role: 'assistant' },
              content: { content_type: 'text', parts: ['That shows a spike in CPU usage.'] },
              recipient: 'all',
            },
          },
        },
      },
    };

    const allowedRun = makeDeps();
    const writeAllowed = createWriter(allowedRun.deps, baseConfig, 'user-1', ['image/png']);
    const ok = await writeAllowed(
      structuredClone(imageOnlyRow),
      makeArchive({ img1: Buffer.from('png-bytes') }),
    );
    expect(ok).toBe(true);
    expect(allowedRun.batches[0].messages).toHaveLength(2);
    expect(allowedRun.batches[0].messages[0].files).toHaveLength(1);

    const rejectedRun = makeDeps();
    const writeRejected = createWriter(rejectedRun.deps, disabledUploadsConfig, 'user-1', [
      'image/png',
    ]);
    const savedWithoutImage = await writeRejected(
      structuredClone(imageOnlyRow),
      makeArchive({ img1: Buffer.from('png-bytes') }),
    );
    expect(savedWithoutImage).toBe(true);
    expect(rejectedRun.batches[0].messages).toHaveLength(1);
    expect(rejectedRun.batches[0].messages[0].text).toBe('That shows a spike in CPU usage.');
    expect(rejectedRun.batches[0].messages[0].parentMessageId).toBe(Constants.NO_PARENT);
  });

  it('skips a conversation when its only message is an asset-only node rejected by file policy', async () => {
    const { deps, batches } = makeDeps();
    const write = createWriter(deps, disabledUploadsConfig, 'user-1', ['image/png']);

    const saved = await write(
      {
        format: 'ChatGPT',
        data: {
          title: 'Only rejected image',
          mapping: {
            imgOnly: {
              parent: null,
              message: {
                author: { role: 'user' },
                content: {
                  content_type: 'multimodal_text',
                  parts: [
                    { content_type: 'image_asset_pointer', asset_pointer: 'file-service://img1' },
                  ],
                },
                recipient: 'all',
              },
            },
          },
        },
      },
      makeArchive({ img1: Buffer.from('png-bytes') }),
    );

    expect(saved).toBe(false);
    expect(batches[0].messages).toHaveLength(0);
  });

  it('deduplicates repeat imports of a 5000-message recursive LibreChat export without overflowing JSON.stringify', async () => {
    const parts = [
      '{"conversationId":"convo-5000","endpoint":"openAI","title":"Huge Chat","recursive":true,"messages":[',
    ];
    for (let i = 0; i < 5000; i++) {
      parts.push(
        `{"messageId":"m-${i}","parentMessageId":"${i === 0 ? Constants.NO_PARENT : `m-${i - 1}`}","text":"msg ${i}","children":[`,
      );
    }
    for (let i = 0; i < 5000; i++) {
      parts.push(']}');
    }
    parts.push(']}');
    const raw = Buffer.from(parts.join(''));
    const limits = conversationImportsSchema.parse({});
    const firstParsed = parse(raw, limits) as Record<string, unknown>;
    const secondParsed = parse(raw, limits) as Record<string, unknown>;

    const digests = new Set<string>();
    const { deps } = makeDeps({
      prepareConversationImport: async (_user, digest, write) => {
        if (digests.has(digest)) {
          return false;
        }
        digests.add(digest);
        return write(async () => {});
      },
    });
    const write = createWriter(deps, baseConfig, 'user-1', []);
    expect(await write({ format: 'LibreChat', data: firstParsed }, makeArchive())).toBe(true);
    expect(await write({ format: 'LibreChat', data: secondParsed }, makeArchive())).toBe(false);
    expect(digests.size).toBe(1);

    // Same 70-message recursive export produces the exact legacy JSON.stringify digest
    // across both maxDepth=128 (deep iterative path) and maxDepth=256 (shallow path)
    const parts70 = [
      '{"conversationId":"convo-70","endpoint":"openAI","title":"Chat 70","recursive":true,"messages":[',
    ];
    for (let i = 0; i < 70; i++) {
      parts70.push(
        `{"messageId":"m-${i}","parentMessageId":"${i === 0 ? Constants.NO_PARENT : `m-${i - 1}`}","text":"msg ${i}","children":[`,
      );
    }
    for (let i = 0; i < 70; i++) {
      parts70.push(']}');
    }
    parts70.push(']}');
    const raw70Text = parts70.join('');
    const legacyDigest70 = createHash('sha256')
      .update('LibreChat')
      .update(JSON.stringify(JSON.parse(raw70Text)))
      .digest('hex');
    const raw70 = Buffer.from(raw70Text);
    const deep70 = parse(raw70, { ...limits, maxDepth: 128 }) as Record<string, unknown>;
    const shallow70 = parse(raw70, { ...limits, maxDepth: 256 }) as Record<string, unknown>;
    expect(deep70.recursive).toBe(false);
    expect(shallow70.recursive).toBe(true);
    expect(await write({ format: 'LibreChat', data: deep70 }, makeArchive())).toBe(true);
    expect(digests.has(legacyDigest70)).toBe(true);
    expect(await write({ format: 'LibreChat', data: shallow70 }, makeArchive())).toBe(false);
    expect(digests.size).toBe(2);

    // Pre-existing legacy digest seeded from a shallow 10-message export is still recognized
    const raw10 =
      '{"conversationId":"convo-10","recursive":true,"messages":[{"messageId":"a","text":"hi","children":[]}]}';
    const legacyDigest10 = createHash('sha256')
      .update('LibreChat')
      .update(JSON.stringify(JSON.parse(raw10)))
      .digest('hex');
    digests.add(legacyDigest10);
    const parsed10 = parse(Buffer.from(raw10), limits) as Record<string, unknown>;
    expect(await write({ format: 'LibreChat', data: parsed10 }, makeArchive())).toBe(false);
  });
});
