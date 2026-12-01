import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, FileContext, FileSources, mergeFileConfig } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn() },
}));

import {
  AgentAttachmentLimitError,
  AgentAttachmentPolicyError,
  assertAgentAttachmentLimits,
  createAgentMemoryCallback,
  collectAgentAttachmentStats,
  collectFileIds,
  collectTurnHistoricalIds,
  partitionRequestAttachments,
  collectHistoricalAttachmentIds,
  admitSteerAttachmentHistory,
  rollbackSteerAttachmentHistory,
  buildAgentScopedContext,
  getAgentContextAttachments,
  buildAgentContextAttachmentsByAgentId,
  isModelBoundAttachmentFile,
  isToolOwnedAttachment,
  estimateAttachmentTokens,
  planInlineAttachmentBudget,
} from './attachments';
import { applyTurnDelivery, resolveTurnDeliveryRouting } from './files/delivery';

const makeTextFile = (file_id: string, filename: string, text: string): IMongoFile =>
  ({
    file_id,
    filename,
    text,
    bytes: 0,
    source: FileSources.text,
  }) as IMongoFile;

describe('retained search ownership', () => {
  it('keeps confirmed-deleted code destinations tool-owned without a live pointer', () => {
    const file = { embedded: false, metadata: { codeDestination: true } } as IMongoFile;
    expect(isToolOwnedAttachment(file)).toBe(true);
    expect(isModelBoundAttachmentFile(file)).toBe(false);
  });

  it('keeps markerless search files tool-owned while vectors await repair', () => {
    const file = { embedded: false, metadata: { searchDestination: true } } as IMongoFile;
    expect(isToolOwnedAttachment(file)).toBe(true);
    expect(isModelBoundAttachmentFile(file)).toBe(false);
    expect(isToolOwnedAttachment({ embedded: false } as IMongoFile)).toBe(false);
  });
});

describe('agent attachment helpers', () => {
  it('excludes tool-only files while retaining extracted text files', () => {
    expect(isModelBoundAttachmentFile({ file_id: 'rag', embedded: true } as IMongoFile)).toBe(
      false,
    );
    expect(
      isModelBoundAttachmentFile({
        file_id: 'code',
        metadata: { codeEnvRef: { file_id: 'code-file', storage_session_id: 'session' } },
      } as IMongoFile),
    ).toBe(false);
    expect(
      isModelBoundAttachmentFile({
        file_id: 'text',
        source: FileSources.text,
        embedded: true,
        text: 'injected context',
      } as IMongoFile),
    ).toBe(true);
    expect(
      isModelBoundAttachmentFile({
        file_id: 'text-with-code-ref',
        llmDeliveryPath: 'text',
        text: 'context survives provisioning',
        metadata: { codeEnvRef: { file_id: 'code-file', storage_session_id: 'session' } },
      } as IMongoFile),
    ).toBe(true);
    expect(
      isModelBoundAttachmentFile({
        file_id: 'empty-text',
        source: FileSources.text,
        text: '',
      } as IMongoFile),
    ).toBe(false);
    expect(
      isModelBoundAttachmentFile({
        file_id: 'lazy-code-file',
        llmDeliveryPath: 'none',
        bytes: 200 * 1024 * 1024,
      } as IMongoFile),
    ).toBe(false);
    expect(
      isModelBoundAttachmentFile({
        file_id: 'provider-with-code-ref',
        llmDeliveryPath: 'provider',
        metadata: { codeEnvRef: { file_id: 'code-file', storage_session_id: 'session' } },
      } as IMongoFile),
    ).toBe(true);
  });

  it('summarizes unique attachment bytes and extracted text', () => {
    const stats = collectAgentAttachmentStats([
      { file_id: 'file-1', bytes: 12, type: 'text/plain', text: 'hello' },
      { file_id: 'file-1', bytes: 12, type: 'text/plain', text: 'hello' },
      { file_id: 'file-2', bytes: 8, type: 'application/pdf', text: 'world!' },
    ]);

    expect(stats).toMatchObject({
      attachmentCount: 2,
      totalKnownBytes: 20,
      extractedTextChars: 11,
    });
    expect(stats.files).toEqual([
      { fileId: 'file-1', mimeType: 'text/plain', bytes: 12, extractedTextChars: 5 },
      { fileId: 'file-2', mimeType: 'application/pdf', bytes: 8, extractedTextChars: 6 },
    ]);
  });

  it('counts only new files while retaining historical context budgets', () => {
    const historical = Array.from({ length: 11 }, (_, index) => ({
      file_id: `history-${index}`,
      bytes: 10,
      text: 'context',
    }));
    const current = { file_id: 'current', bytes: 5, text: 'new' };
    const historicalFileIds = collectHistoricalAttachmentIds(historical, [current]);
    const stats = assertAgentAttachmentLimits({
      attachments: [...historical, current],
      historicalFileIds,
      fileConfig: { endpoints: { agents: { fileLimit: 1 } } },
    });

    expect(stats).toMatchObject({
      attachmentCount: 1,
      totalKnownBytes: 115,
      extractedTextChars: 80,
    });
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: historical,
        historicalFileIds,
        fileConfig: { fileContextCharLimit: 10 },
      }),
    ).toThrow(expect.objectContaining({ limitType: 'extracted_text' }));
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: historical,
        historicalFileIds,
        fileConfig: { fileContextSizeLimit: 0.00001 },
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes' }));
  });

  it('counts resubmitted historical files and unidentified files as current', () => {
    const first = { file_id: 'first' };
    const second = { file_id: 'second' };
    const historicalFileIds = collectHistoricalAttachmentIds([first, second], [first]);
    expect(historicalFileIds).toEqual(new Set(['second']));
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [first, first, second, {}],
        historicalFileIds,
        fileConfig: { endpoints: { agents: { fileLimit: 1 } } },
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2, limit: 1 }));
  });

  it('reads only the files the request named as new, not those primed again beside them', () => {
    const fresh = { file_id: 'fresh' };
    const earlier = Array.from({ length: 10 }, (_, index) => ({ file_id: `earlier-${index}` }));
    const handed = [fresh, ...earlier];

    const { named, primed } = partitionRequestAttachments(handed, [fresh]);
    /** The replay skips what the turn was already handed, so it names none of them itself. */
    const historicalFileIds = collectHistoricalAttachmentIds([...primed], named);

    expect(named).toEqual([fresh]);
    expect(primed).toEqual(earlier);
    expect(historicalFileIds.size).toBe(10);
    expect(
      assertAgentAttachmentLimits({
        attachments: handed,
        historicalFileIds,
        fileConfig: { endpoints: { agents: { fileLimit: 10 } } },
      }).attachmentCount,
    ).toBe(1);
  });

  it('keeps an earlier file the request names again as new', () => {
    const first = { file_id: 'first' };
    const second = { file_id: 'second' };

    const { named, primed } = partitionRequestAttachments(
      [first, second, null, {}],
      [second, { file_id: 'gone' }],
    );

    expect(named).toEqual([second]);
    expect(primed).toEqual([first]);
    expect(collectHistoricalAttachmentIds([first, second, ...primed], named)).toEqual(
      new Set(['first']),
    );
  });

  it('works out the earlier files the same way wherever a turn asks', () => {
    const fresh = { file_id: 'fresh' };
    const earlier = [{ file_id: 'earlier-0' }, { file_id: 'earlier-1' }];
    const handed = [fresh, ...earlier];
    const ids = new Set(['earlier-0', 'earlier-1']);

    /** The replay knows none of them: it skips what the turn was already handed. */
    expect(
      collectTurnHistoricalIds({ historical: [], attachments: handed, requested: [fresh] }),
    ).toEqual(ids);
    /** The final admission and a resume know all of them from the stored history. */
    expect(
      collectTurnHistoricalIds({ historical: earlier, attachments: handed, requested: [fresh] }),
    ).toEqual(ids);
    expect(
      collectTurnHistoricalIds({ historical: earlier, attachments: earlier, requested: [] }),
    ).toEqual(ids);
    /** A request that names an earlier file again makes it new, and a caller that reports
     *  nothing has every attachment read as named. */
    expect(
      collectTurnHistoricalIds({
        historical: earlier,
        attachments: handed,
        requested: [fresh, earlier[0]],
      }),
    ).toEqual(new Set(['earlier-1']));
    expect(
      collectTurnHistoricalIds({ historical: earlier, attachments: handed, requested: undefined }),
    ).toEqual(new Set());
  });

  it('reads a request that named no file as bringing none', () => {
    const handed = [{ file_id: 'first' }, { file_id: 'second' }];

    expect(partitionRequestAttachments(handed, [])).toEqual({ named: [], primed: handed });
  });

  it('reads every attachment as named for a caller that does not say which were', () => {
    const handed = [{ file_id: 'first' }, null, {}];

    expect(partitionRequestAttachments(handed, undefined)).toEqual({ named: handed, primed: [] });
    expect(partitionRequestAttachments(handed, null)).toEqual({ named: handed, primed: [] });
  });

  it('rolls back repeated historical occurrences without excluding a retained current file', () => {
    const historical = { file_id: 'history' };
    const current = { file_id: 'current' };
    const state = admitSteerAttachmentHistory({
      historicalFileIds: new Set([historical.file_id]),
      attachments: [historical, historical, current, {}],
    });
    expect(state.historicalFileIds).toEqual(new Set());
    rollbackSteerAttachmentHistory({ state, attachments: [historical] });
    expect(state.historicalFileIds).toEqual(new Set());
    const historicalFileIds = rollbackSteerAttachmentHistory({
      state,
      attachments: [historical, current, {}, { file_id: 'untracked' }],
    });
    expect(historicalFileIds).toEqual(new Set([historical.file_id]));
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [historical, current, { file_id: 'later' }],
        historicalFileIds,
        fileConfig: { endpoints: { agents: { fileLimit: 1 } } },
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2 }));
  });

  it('preserves exclusions when a legacy admission has no history ledger', () => {
    const historicalFileIds = new Set(['history']);
    expect(
      rollbackSteerAttachmentHistory({ historicalFileIds, attachments: [{ file_id: 'history' }] }),
    ).toBe(historicalFileIds);
  });

  it('counts bytes once per repeated model injection when requested', () => {
    const repeated = {
      file_id: 'replayed-pdf',
      bytes: 70 * 1024 * 1024,
      type: 'application/pdf',
    };

    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [repeated, repeated],
        fileConfig: { fileContextSizeLimit: 128 },
        countRepeatedExtractedText: true,
      }),
    ).toThrow(
      expect.objectContaining({
        limitType: 'bytes',
        observed: 140 * 1024 * 1024,
      }),
    );
  });

  it.each([
    {
      name: 'attachment count',
      files: [
        { file_id: 'file-1', bytes: 1 },
        { file_id: 'file-2', bytes: 1 },
      ],
      fileConfig: { endpoints: { agents: { fileLimit: 1 } } },
      limitType: 'count',
    },
    {
      name: 'aggregate bytes',
      files: [{ file_id: 'file-1', bytes: 2 * 1024 * 1024 }],
      fileConfig: { endpoints: { agents: { totalSizeLimit: 1 } } },
      limitType: 'bytes',
    },
    {
      name: 'aggregate extracted text',
      files: [{ file_id: 'file-1', bytes: 1, text: 'too long' }],
      fileConfig: { fileContextCharLimit: 4 },
      limitType: 'extracted_text',
    },
  ])('rejects turns over the configured $name limit', ({ files, fileConfig, limitType }) => {
    const req = { config: { fileConfig } };

    expect(() => assertAgentAttachmentLimits({ attachments: files, req })).toThrow(
      expect.objectContaining<Partial<AgentAttachmentLimitError>>({
        code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
        limitType: limitType as AgentAttachmentLimitError['limitType'],
      }),
    );
  });

  it('applies the context-size default to a provider-backed agent', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'large', bytes: 200 * 1024 * 1024 }],
        req: { config: {} },
        endpoint: EModelEndpoint.openAI,
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes' }));
  });

  it('falls back to the agents file limit for a provider-backed agent', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: { config: { fileConfig: { endpoints: { agents: { fileLimit: 1 } } } } },
        endpoint: EModelEndpoint.openAI,
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2, limit: 1 }));
  });

  it('falls back to the agents file limit for a partial provider config', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: {
          config: {
            fileConfig: {
              endpoints: {
                agents: { fileLimit: 1 },
                openAI: { supportedMimeTypes: ['^text/plain$'] },
              },
            },
          },
        },
        endpoint: EModelEndpoint.openAI,
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2, limit: 1 }));
  });

  it('prefers an explicit backing-provider file limit over the agents fallback', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: {
          config: {
            fileConfig: {
              endpoints: { agents: { fileLimit: 1 }, openAI: { fileLimit: 2 } },
            },
          },
        },
        endpoint: EModelEndpoint.openAI,
      }),
    ).not.toThrow();
  });

  it('prefers the generic custom file limit over the agents fallback', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: {
          config: {
            fileConfig: {
              endpoints: { agents: { fileLimit: 10 }, custom: { fileLimit: 1 } },
            },
          },
        },
        endpoint: 'Moonshot',
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2, limit: 1 }));
  });

  it('does not borrow a generic custom file limit through a selected named config', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: {
          config: {
            fileConfig: {
              endpoints: {
                Moonshot: { supportedMimeTypes: ['^text/plain$'] },
                custom: { fileLimit: 10 },
                default: { fileLimit: 1 },
              },
            },
          },
        },
        endpoint: 'Moonshot',
      }),
    ).toThrow(expect.objectContaining({ limitType: 'count', observed: 2, limit: 1 }));
  });

  it('prefers an exact custom endpoint key over a colliding normalized key', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'one' }, { file_id: 'two' }],
        req: {
          config: {
            fileConfig: {
              endpoints: {
                'foo-bar': { fileLimit: 1 },
                foobar: { fileLimit: 2 },
              },
            },
          },
        },
        endpoint: 'foobar',
      }),
    ).not.toThrow();
  });

  it('preserves an explicit backing-endpoint aggregate override', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'large', bytes: 200 * 1024 * 1024 }],
        req: {
          config: { fileConfig: { endpoints: { openAI: { totalSizeLimit: 256 } } } },
        },
        endpoint: EModelEndpoint.openAI,
      }),
    ).not.toThrow();
  });

  it('falls back to the agents aggregate limit for a provider-backed agent', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'large', bytes: 21 * 1024 * 1024 }],
        req: {
          config: { fileConfig: { endpoints: { agents: { totalSizeLimit: 20 } } } },
        },
        endpoint: EModelEndpoint.openAI,
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes', limit: 20 * 1024 * 1024 }));
  });

  it('honors the generic custom-endpoint aggregate fallback', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'custom-file', bytes: 2 * 1024 * 1024 }],
        req: {
          config: { fileConfig: { endpoints: { custom: { totalSizeLimit: 1 } } } },
        },
        endpoint: 'Named Compatible Provider',
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes', limit: 1024 * 1024 }));
  });

  it('does not borrow an agents aggregate limit through a selected partial custom config', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'custom-file', bytes: 200 * 1024 * 1024 }],
        req: {
          config: {
            fileConfig: {
              endpoints: {
                agents: { totalSizeLimit: 256 },
                custom: { fileLimit: 5 },
              },
            },
          },
        },
        endpoint: 'Named Compatible Provider',
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes', limit: 128 * 1024 * 1024 }));
  });

  it('honors the explicitly configured default aggregate fallback', () => {
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'default-file', bytes: 2 * 1024 * 1024 }],
        req: {
          config: { fileConfig: { endpoints: { default: { totalSizeLimit: 1 } } } },
        },
        endpoint: EModelEndpoint.openAI,
      }),
    ).toThrow(expect.objectContaining({ limitType: 'bytes', limit: 1024 * 1024 }));
  });

  it('logs memory snapshots around model execution when attachments are present', () => {
    const loggerInfo = logger.info as jest.Mock;
    loggerInfo.mockClear();
    const callback = createAgentMemoryCallback({
      conversationId: 'conversation-1',
      messageId: 'message-1',
      attachments: [makeTextFile('file-1', 'file.txt', 'context')],
    });

    callback.handleChatModelStart(undefined, [], 'run-1');
    callback.handleLLMEnd({}, 'run-1');

    expect(loggerInfo.mock.calls.map(([, fields]) => fields.phase)).toEqual([
      'before_model',
      'after_model',
    ]);
    expect(loggerInfo).toHaveBeenLastCalledWith(
      '[AgentAttachmentMemory] snapshot',
      expect.objectContaining({
        modelRunId: 'run-1',
        attachmentCount: 1,
        extractedTextChars: 7,
        rss: expect.any(Number),
        heapUsed: expect.any(Number),
        external: expect.any(Number),
        arrayBuffers: expect.any(Number),
      }),
    );
  });

  it('does not log attachment snapshots for runs without attachments', () => {
    const loggerInfo = logger.info as jest.Mock;
    loggerInfo.mockClear();
    const callback = createAgentMemoryCallback({ attachments: [] });

    callback.handleChatModelStart(undefined, [], 'run-1');
    callback.handleLLMEnd({}, 'run-1');

    expect(loggerInfo).not.toHaveBeenCalled();
  });

  it('counts repeated binary bytes in memory snapshots', () => {
    const loggerInfo = logger.info as jest.Mock;
    loggerInfo.mockClear();
    const repeated = {
      file_id: 'replayed-pdf',
      bytes: 70 * 1024 * 1024,
      type: 'application/pdf',
    } as IMongoFile;
    const callback = createAgentMemoryCallback({
      attachments: [repeated, repeated],
      countRepeatedExtractedText: true,
    });

    callback.handleChatModelStart(undefined, [], 'run-replay');

    expect(loggerInfo).toHaveBeenCalledWith(
      '[AgentAttachmentMemory] snapshot',
      expect.objectContaining({ totalKnownBytes: 140 * 1024 * 1024 }),
    );
  });

  it('collects file ids from attachment-like files', () => {
    const fileIds = collectFileIds([
      { file_id: 'file-1' },
      null,
      { file_id: '' },
      { file_id: 'file-2' },
      { file_id: 'file-1' },
    ]);

    expect(Array.from(fileIds)).toEqual(['file-1', 'file-2']);
  });

  it('builds an agent context attachment map from initialized configs', () => {
    const file = makeTextFile('context-file', 'context.txt', 'context');
    const attachmentsByAgentId = buildAgentContextAttachmentsByAgentId([
      { id: 'agent-a', agentContextAttachments: [file] },
      { id: 'agent-b', agentContextAttachments: [] },
      { id: null, agentContextAttachments: [file] },
      undefined,
    ]);

    expect(attachmentsByAgentId.size).toBe(1);
    expect(attachmentsByAgentId.get('agent-a')).toEqual([file]);
  });

  it('collects attachments from nested graph members', () => {
    const memberFile = makeTextFile('member-file', 'member.txt', 'member context');
    const attachmentsByAgentId = buildAgentContextAttachmentsByAgentId([
      {
        id: 'parent',
        subagentGraphConfigs: [
          {
            memberConfigs: [{ id: 'graph-member', agentContextAttachments: [memberFile] }],
          },
        ],
      },
    ]);

    expect(attachmentsByAgentId.get('graph-member')).toEqual([memberFile]);
  });

  it('filters shared request files out of scoped context attachments', () => {
    const shared = makeTextFile('shared-file', 'shared.txt', 'shared');
    const scoped = makeTextFile('scoped-file', 'scoped.txt', 'scoped');

    const attachments = getAgentContextAttachments({
      agentId: 'agent-a',
      attachmentsByAgentId: new Map([['agent-a', [shared, scoped]]]),
      excludeFileIds: new Set(['shared-file']),
    });

    expect(attachments).toEqual([scoped]);
  });

  it('builds scoped context only from non-shared context documents', async () => {
    const shared = makeTextFile('shared-file', 'shared.txt', 'Shared duplicate context');
    const scoped = makeTextFile('scoped-file', 'scoped.txt', 'Scoped private context');
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {},
    } as unknown as ServerRequest;

    const scopedContext = await buildAgentScopedContext({
      agentIds: ['agent-a', 'agent-b'],
      attachmentsByAgentId: new Map([
        ['agent-a', [shared, scoped]],
        ['agent-b', [shared]],
      ]),
      sharedRunAttachmentIds: new Set(['shared-file']),
      req,
      tokenCountFn: (text) => text.length,
    });

    expect(scopedContext.get('agent-a')).toContain('Scoped private context');
    expect(scopedContext.get('agent-a')).not.toContain('Shared duplicate context');
    expect(scopedContext.has('agent-b')).toBe(false);
  });

  it('counts repeated extracted context once per agent injection', async () => {
    const repeatedContext = makeTextFile('shared-context', 'shared.txt', 'x'.repeat(600_000));
    const req = {
      body: { fileTokenLimit: 1_000_000 },
      config: { fileConfig: { fileContextCharLimit: 1_000_000 } },
    } as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['agent-a', 'agent-b'],
        attachmentsByAgentId: new Map([
          ['agent-a', [repeatedContext]],
          ['agent-b', [repeatedContext]],
        ]),
        req,
      }),
    ).rejects.toMatchObject({
      code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
      limitType: 'extracted_text',
      observed: 1_200_000,
    });
  });

  it('applies each agent backing endpoint limit before scoped extraction', async () => {
    const oversized = {
      ...makeTextFile('moonshot-file', 'moonshot.txt', 'context'),
      bytes: 2 * 1024 * 1024,
    };
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: { endpoints: { Moonshot: { fileLimit: 10, totalSizeLimit: 1 } } },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['primary', 'secondary'],
        attachmentsByAgentId: new Map([['secondary', [oversized]]]),
        endpointsByAgentId: new Map([
          ['primary', { endpoint: 'openAI' }],
          ['secondary', { endpoint: 'Moonshot' }],
        ]),
        req,
      }),
    ).rejects.toMatchObject({
      code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
      limitType: 'bytes',
    });
  });

  it('applies each agent backing endpoint limit to shared attachments', async () => {
    const sharedAttachments = [
      makeTextFile('shared-1', 'shared-1.txt', 'one'),
      makeTextFile('shared-2', 'shared-2.txt', 'two'),
    ];
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: {
          endpoints: { openAI: { fileLimit: 10 }, Moonshot: { fileLimit: 1 } },
        },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['primary', 'secondary'],
        attachmentsByAgentId: new Map(),
        sharedAttachments,
        sharedRunAttachmentIds: new Set(sharedAttachments.map(({ file_id }) => file_id)),
        endpointsByAgentId: new Map([
          ['primary', { endpoint: 'openAI' }],
          ['secondary', { endpoint: 'Moonshot' }],
        ]),
        req,
      }),
    ).rejects.toMatchObject({
      code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
      limitType: 'count',
      observed: 2,
      limit: 1,
    });
  });

  it('does not count historical shared or scoped files at context extraction', async () => {
    const historical = Array.from({ length: 11 }, (_, index) =>
      makeTextFile(`history-${index}`, `history-${index}.txt`, 'history'),
    );
    const current = makeTextFile('current', 'current.txt', 'current');
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {},
    } as ServerRequest;
    req.config = {
      ...req.config!,
      fileConfig: { endpoints: { agents: { fileLimit: 1 } } },
    };
    await expect(
      buildAgentScopedContext({
        agentIds: ['agent-a'],
        sharedAttachments: [...historical.slice(0, 8), current],
        historicalFileIds: collectHistoricalAttachmentIds(historical, [current]),
        attachmentsByAgentId: new Map([['agent-a', historical.slice(8)]]),
        req,
      }),
    ).resolves.toEqual(new Map([['agent-a', expect.stringContaining('history')]]));
  });

  it('rejects shared attachments incompatible with a receiving agent', async () => {
    const sharedAttachment = {
      ...makeTextFile('shared-pdf', 'shared.pdf', ''),
      source: FileSources.local,
      type: 'application/pdf',
      bytes: 1,
    };
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: {
          endpoints: { Moonshot: { fileLimit: 10, supportedMimeTypes: ['^text/plain$'] } },
        },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['secondary'],
        attachmentsByAgentId: new Map(),
        sharedAttachments: [sharedAttachment],
        endpointsByAgentId: new Map([['secondary', { endpoint: 'Moonshot' }]]),
        req,
      }),
    ).rejects.toBeInstanceOf(AgentAttachmentPolicyError);
  });

  it('does not apply the primary file count limit across disjoint private scopes', async () => {
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: {
          endpoints: { openAI: { fileLimit: 1 }, Moonshot: { fileLimit: 10 } },
        },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['primary', 'secondary'],
        attachmentsByAgentId: new Map([
          [
            'secondary',
            [
              makeTextFile('secondary-1', 'secondary-1.txt', 'one'),
              makeTextFile('secondary-2', 'secondary-2.txt', 'two'),
            ],
          ],
        ]),
        endpointsByAgentId: new Map([
          ['primary', { endpoint: 'openAI' }],
          ['secondary', { endpoint: 'Moonshot' }],
        ]),
        req,
      }),
    ).resolves.toEqual(new Map([['secondary', expect.stringContaining('secondary-1.txt')]]));
  });

  it('uses the global byte cap across disjoint private scopes', async () => {
    const secondaryContext = {
      ...makeTextFile('secondary-large', 'secondary-large.txt', 'context'),
      bytes: 2 * 1024 * 1024,
    };
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: {
          endpoints: {
            openAI: { fileLimit: 10, totalSizeLimit: 1 },
            Moonshot: { fileLimit: 10, totalSizeLimit: 10 },
          },
        },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['primary', 'secondary'],
        attachmentsByAgentId: new Map([['secondary', [secondaryContext]]]),
        endpointsByAgentId: new Map([
          ['primary', { endpoint: 'openAI' }],
          ['secondary', { endpoint: 'Moonshot' }],
        ]),
        endpoint: 'openAI',
        req,
      }),
    ).resolves.toEqual(new Map([['secondary', expect.stringContaining('secondary-large.txt')]]));
  });

  it('filters endpoint-incompatible scoped resources before admission', async () => {
    const unsupported = Array.from({ length: 11 }, (_, index) => ({
      ...makeTextFile(`binary-${index}`, `binary-${index}.bin`, ''),
      source: FileSources.local,
      type: 'application/octet-stream',
      bytes: 1,
    }));
    const req = {
      body: { fileTokenLimit: 1000 },
      config: {
        fileConfig: {
          endpoints: { Moonshot: { fileLimit: 10, supportedMimeTypes: ['^text/plain$'] } },
        },
      },
    } as unknown as ServerRequest;

    await expect(
      buildAgentScopedContext({
        agentIds: ['secondary'],
        attachmentsByAgentId: new Map([['secondary', unsupported]]),
        endpointsByAgentId: new Map([
          ['secondary', { endpoint: 'Moonshot', endpointType: EModelEndpoint.custom }],
        ]),
        req,
      }),
    ).resolves.toEqual(new Map());
  });
});

describe('files that belong to a tool', () => {
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const sandboxRef = {
    kind: 'user',
    id: 'user-1',
    file_id: 'sandbox-file',
    storage_session_id: 's1',
  };

  it('keeps a code output tool-owned after priming clears its expired sandbox references', () => {
    const output = {
      file_id: 'rows-json',
      type: 'application/json',
      context: FileContext.execute_code,
      text: '{"rows":[]}',
      metadata: {},
    } as unknown as IMongoFile;

    expect(isToolOwnedAttachment(output)).toBe(true);
    expect(isModelBoundAttachmentFile(output)).toBe(false);
  });

  it('still treats a route-less user upload without tool references as prompt content', () => {
    const upload = {
      file_id: 'legacy-upload',
      type: 'application/pdf',
      context: FileContext.message_attachment,
      metadata: {},
    } as unknown as IMongoFile;

    expect(isToolOwnedAttachment(upload)).toBe(false);
    expect(isModelBoundAttachmentFile(upload)).toBe(true);
  });

  it('admits a Run Code thread shaped like the one the history limit locked', () => {
    /* Spreadsheets routed to tools with text stored for the fallback, one screenshot, and the
     * code outputs of an earlier run whose expired sandbox references priming cleared. Counted
     * as prompt attachments, the outputs and the spreadsheets' fallback text filled the per-turn
     * count past its default of ten, so every later turn was refused. */
    const config = {
      fileConfig: {
        textFallbackWithoutTools: true,
        endpoints: {
          default: { defaultLLMDeliveryPath: { overrides: { [XLSX]: 'none' as const } } },
        },
      },
    };
    const routing = resolveTurnDeliveryRouting({
      agent: { provider: EModelEndpoint.bedrock, endpoint: EModelEndpoint.bedrock },
      config,
    });
    const consumers = { executeCode: true, fileSearch: false };
    const sheet = (file_id: string, extra: object = {}) =>
      ({
        file_id,
        type: XLSX,
        bytes: 200_000,
        source: FileSources.local,
        context: FileContext.message_attachment,
        llmDeliveryPath: 'none',
        text: 'x'.repeat(110_000),
        metadata: { destinationChosen: false },
        ...extra,
      }) as unknown as IMongoFile;
    const olderSheets = ['q3-actuals', 'q3-budget', 'q3-map'].map((id) =>
      sheet(id, {
        llmDeliveryPath: 'text',
        metadata: { destinationChosen: false, codeEnvRef: sandboxRef },
      }),
    );
    const newSheets = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => sheet(id));
    const screenshot = {
      file_id: 'screenshot',
      type: 'image/png',
      bytes: 380_971,
      source: FileSources.local,
      context: FileContext.message_attachment,
      llmDeliveryPath: 'provider',
      metadata: { destinationChosen: false },
    } as unknown as IMongoFile;
    const outputs = Array.from(
      { length: 8 },
      (_, index) =>
        ({
          file_id: `output-${index}`,
          type: 'application/json',
          bytes: 20_000,
          source: FileSources.local,
          context: FileContext.execute_code,
          text: 'y'.repeat(20_000),
          metadata: {},
        }) as unknown as IMongoFile,
    );

    const admitted = applyTurnDelivery([...olderSheets, screenshot, ...newSheets, ...outputs], {
      routing,
      consumers,
    }).filter(isModelBoundAttachmentFile);

    expect(admitted.map((file) => file.file_id)).toEqual(['screenshot']);
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: admitted,
        fileConfig: config.fileConfig,
        endpoint: EModelEndpoint.bedrock,
        countRepeatedExtractedText: true,
      }),
    ).not.toThrow();
  });
});

describe('planInlineAttachmentBudget', () => {
  const routing = {
    fileConfig: mergeFileConfig(undefined),
    endpointConfig: { llmDeliveryPolicy: 'automatic' as const } as Record<string, unknown>,
    endpoint: 'anthropic',
    sttConfigured: false,
  };
  const room = 995_904;
  const budget = 497_952;
  const pdfs = Array.from({ length: 15 }, (_, i) => ({
    file_id: `p${i}`,
    filename: `p${i}.pdf`,
    type: 'application/pdf',
    bytes: 2_400_000,
    llmDeliveryPath: 'provider',
    metadata: { destinationChosen: false },
  }));
  const plan = (
    files: Array<Record<string, unknown> & { file_id: string }>,
    consumers: { executeCode: boolean; fileSearch: boolean },
    budgetTokens = budget,
    limitTokens = room,
    route = routing,
  ) =>
    planInlineAttachmentBudget(files, {
      routing: route as unknown as Parameters<typeof planInlineAttachmentBudget>[1]['routing'],
      consumers,
      budgetTokens,
      limitTokens,
    });

  it('prices files before encoding', () => {
    expect(estimateAttachmentTokens(pdfs[0], 'provider')).toBe(86_000);
    expect(estimateAttachmentTokens({ text: 'x'.repeat(9_452_368) }, 'text')).toBe(2_363_092);
    expect(
      estimateAttachmentTokens(
        { type: 'application/pdf', bytes: 1_000_000, text: 'x'.repeat(1_900_000) },
        'provider',
      ),
    ).toBe(475_000);
  });

  it('prices a PDF by its pages and text, as Bedrock measured them', () => {
    const measured = (bytes: number, pageCount: number, textChars: number) => ({
      type: 'application/pdf',
      bytes,
      metadata: { pageCount, textChars },
    });
    const big = estimateAttachmentTokens(measured(2_400_000, 40, 271_780), 'provider');
    const small = estimateAttachmentTokens(measured(300_000, 10, 67_870), 'provider');
    expect(big).toBe(172_712);
    expect(small).toBe(43_148);
    expect(Math.abs(big - 171_779) / 171_779).toBeLessThan(0.05);
    expect(Math.abs(small - 43_318) / 43_318).toBeLessThan(0.05);
  });

  it('never prices a measured PDF below its size, which pruning still counts', () => {
    expect(
      estimateAttachmentTokens(
        { type: 'application/pdf', bytes: 14_708_922, metadata: { pageCount: 14, textChars: 0 } },
        'provider',
      ),
    ).toBe(524_000);
  });

  it('does not read pages from text, which may be OCR markdown', () => {
    const text = ('a'.repeat(100) + '\n').repeat(2_400);
    expect(
      estimateAttachmentTokens({ type: 'application/pdf', bytes: 2_400_000, text }, 'provider'),
    ).toBe(86_000);
  });

  it('moves the largest until the rest fit', () => {
    const expected = Array.from({ length: 10 }, (_, i) => `p${i}`).sort();
    const consumers = { executeCode: true, fileSearch: true };
    expect([...plan(pdfs, consumers)].sort()).toEqual(expected);
    expect([...plan([...pdfs].reverse(), consumers)].sort()).toEqual(expected);
  });

  it('moves measured PDFs the size estimate would have kept', () => {
    const measured = pdfs.slice(0, 5).map((file) => ({
      ...file,
      metadata: { ...file.metadata, pageCount: 40, textChars: 271_780 },
    }));
    const consumers = { executeCode: true, fileSearch: true };
    expect([...plan(measured, consumers)].sort()).toEqual(['p0', 'p1', 'p2']);
  });

  it('refuses a turn that cannot fit the window', () => {
    expect(() => plan(pdfs, { executeCode: false, fileSearch: false })).toThrow(
      expect.objectContaining({ limitType: 'context', observed: 1_290_000, limit: room }),
    );
  });

  it('keeps a turn that fits the window without tools', () => {
    const one = [{ ...pdfs[0], bytes: 525_000 }];
    expect(plan(one, { executeCode: false, fileSearch: false }, 13_952, 27_904).size).toBe(0);
  });

  it('moves a too-large CSV to File Search without Run Code', () => {
    const csv = {
      file_id: 'csv',
      filename: 'data.csv',
      type: 'text/csv',
      text: 'x'.repeat(9_452_368),
      llmDeliveryPath: 'text',
      metadata: { destinationChosen: false },
    };
    expect(plan([csv], { executeCode: false, fileSearch: true })).toEqual(new Set(['csv']));
  });

  it('moves a document over the extracted-text limit', () => {
    const txt = {
      file_id: 'txt',
      filename: 'notes.txt',
      type: 'text/plain',
      text: 'x'.repeat(1_500_000),
      llmDeliveryPath: 'text',
      metadata: { destinationChosen: false },
    };
    expect(plan([txt], { executeCode: false, fileSearch: true }).size).toBe(1);
  });

  it('leaves a letter and a photo alone', () => {
    const letter = {
      file_id: 'letter',
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      text: 'x'.repeat(20_000),
      llmDeliveryPath: 'text',
      metadata: { destinationChosen: false },
    };
    const photo = {
      file_id: 'photo',
      type: 'image/png',
      bytes: 5_000_000,
      llmDeliveryPath: 'provider',
      metadata: { destinationChosen: false },
    };
    expect(plan([letter, photo], { executeCode: true, fileSearch: true }).size).toBe(0);
  });

  it.each([
    ['an agent file', { context: FileContext.agents }],
    ['a file with a chosen destination', { metadata: { destinationChosen: true } }],
  ])('does not count %s toward the budget', (_name, extra) => {
    const big = {
      ...pdfs[0],
      file_id: 'big',
      bytes: 36_000_000,
      ...extra,
    };
    const expected = Array.from({ length: 10 }, (_, i) => `p${i}`).sort();
    expect([...plan([...pdfs, big], { executeCode: true, fileSearch: true })].sort()).toEqual(
      expected,
    );
  });

  it('caps a text file at the extracted-text limit when deciding to refuse', () => {
    const txt = {
      file_id: 'txt',
      filename: 'notes.txt',
      type: 'text/plain',
      text: 'x'.repeat(4_400_000),
      llmDeliveryPath: 'text',
      metadata: { destinationChosen: false },
    };
    const route = {
      ...routing,
      fileConfig: mergeFileConfig({ fileContextCharLimit: 5_000_000 } as never),
    };
    expect(() =>
      plan([txt], { executeCode: false, fileSearch: false }, budget, room, route),
    ).not.toThrow();
  });

  it('does not move a type the admin routed', () => {
    const route = {
      ...routing,
      endpointConfig: {
        llmDeliveryPolicy: 'automatic' as const,
        defaultLLMDeliveryPath: { overrides: { 'application/pdf': 'provider' } },
      },
    };
    expect(() =>
      plan(pdfs, { executeCode: false, fileSearch: true }, budget, room, route as never),
    ).toThrow(expect.objectContaining({ limitType: 'context' }));
  });
});
