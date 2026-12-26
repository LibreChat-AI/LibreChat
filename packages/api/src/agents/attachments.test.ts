import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, FileContext, FileSources } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn() },
}));

import {
  AgentAttachmentLimitError,
  AgentAttachmentPolicyError,
  assertAgentAttachmentLimits,
  assertAgentUploadTextLimits,
  serializeAttachmentRejection,
  createAgentMemoryCallback,
  collectAgentAttachmentStats,
  collectFileIds,
  collectTurnHistoricalIds,
  partitionRequestAttachments,
  splitCarriedAttachments,
  withoutFilesIn,
  collectHistoricalAttachmentIds,
  admitSteerAttachmentHistory,
  rollbackSteerAttachmentHistory,
  buildAgentScopedContext,
  assertTurnScopeLimits,
  captureAgentTurnScope,
  getTurnScopeEndpoint,
  getAgentContextAttachments,
  buildTurnScopedAttachmentMap,
  buildAgentContextAttachmentsByAgentId,
  isModelBoundAttachmentFile,
  readAgentFiles,
  isToolOwnedAttachment,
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

  it('leaves a file an earlier message carries to that message', () => {
    const doc = { file_id: 'doc' };
    const own = { file_id: 'own' };
    const fresh = { file_id: 'fresh' };

    expect(
      splitCarriedAttachments({
        attachments: [doc, own, fresh],
        modelBound: [doc, fresh],
        messageFiles: { m1: [doc], m3: [own] },
        latestMessageId: 'm3',
      }),
    ).toEqual({ turn: [own, fresh], turnModelBound: [fresh], carried: [doc] });
    expect(withoutFilesIn([doc, fresh, null], [doc])).toEqual([fresh, null]);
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

  it.each([
    { endpoint: EModelEndpoint.anthropic, endpointType: EModelEndpoint.anthropic },
    { endpoint: EModelEndpoint.agents, endpointType: EModelEndpoint.agents },
    { endpoint: 'Named Compatible Provider', endpointType: EModelEndpoint.custom },
  ])(
    'raises the attachment count limit from endpoints.default for $endpoint',
    ({ endpoint, endpointType }) => {
      const files = Array.from({ length: 12 }, (_, index) => ({
        file_id: `file-${index}`,
        bytes: 1,
      }));

      expect(() =>
        assertAgentAttachmentLimits({
          attachments: files,
          req: { config: { fileConfig: { endpoints: { default: { fileLimit: 50 } } } } },
          endpoint,
          endpointType,
        }),
      ).not.toThrow();
    },
  );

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

describe('agent turn scope', () => {
  const req = { user: { id: 'user-1' }, config: {} } as unknown as ServerRequest;
  const primary = { id: 'primary', endpoint: EModelEndpoint.openAI };

  it('keeps the captured request and agent after the source options are cleared', () => {
    const options: Record<string, unknown> | null = {
      req,
      agent: primary,
      endpoint: EModelEndpoint.agents,
      endpointType: EModelEndpoint.custom,
      attachments: [],
    };
    const scope = captureAgentTurnScope(options);
    options.req = null;
    options.agent = null;

    expect(scope).toEqual({
      req,
      agent: primary,
      endpoint: EModelEndpoint.agents,
      endpointType: EModelEndpoint.custom,
    });
    expect(getTurnScopeEndpoint(scope)).toBe(EModelEndpoint.openAI);
    expect(getTurnScopeEndpoint({ endpoint: EModelEndpoint.agents })).toBe(EModelEndpoint.agents);
  });

  it('scopes context files to identified agents and leaves shared files out', () => {
    const own = makeTextFile('own', 'own.txt', 'child only');
    const shared = makeTextFile('shared', 'shared.txt', 'shared');
    const map = buildTurnScopedAttachmentMap({
      scope: { req, agent: primary, endpointType: EModelEndpoint.custom },
      agents: [primary, { id: 'child', endpoint: 'Moonshot' }, { endpoint: 'nameless' }, null],
      attachmentsByAgentId: new Map([
        ['primary', [shared]],
        ['child', [own, shared]],
      ]),
      sharedRunAttachmentIds: new Set(['shared']),
    });

    expect([...map.keys()]).toEqual(['primary', 'child']);
    expect(map.get('primary')).toEqual([]);
    expect(map.get('child')).toEqual([own]);
  });

  it('checks the turn budget against the captured request config', () => {
    const scope = captureAgentTurnScope({
      req: { config: { fileConfig: { fileContextCharLimit: 5 } } } as unknown as ServerRequest,
      agent: primary,
    });

    expect(() =>
      assertTurnScopeLimits({
        scope,
        attachments: [makeTextFile('long', 'long.txt', 'more than five characters')],
      }),
    ).toThrow(AgentAttachmentLimitError);
    expect(
      assertTurnScopeLimits({ scope, attachments: [makeTextFile('short', 'a.txt', 'tiny')] }),
    ).toEqual(expect.objectContaining({ extractedTextChars: 4 }));
  });
});

describe('reading the files that agents carry', () => {
  const req = { body: { fileTokenLimit: 1000 }, config: {} } as unknown as ServerRequest;
  const own = makeTextFile('own', 'own.txt', 'Own private notes');
  const shared = makeTextFile('shared', 'shared.txt', 'Sent with the turn');
  const primary = {
    id: 'primary',
    endpoint: EModelEndpoint.openAI,
    agentContextAttachments: [own],
  };
  const child = { id: 'child', endpoint: null, agentContextAttachments: [own, shared] };

  it('reads each agent its own files, under its own endpoint', async () => {
    const read = jest.fn(buildAgentScopedContext);
    const texts = await readAgentFiles([primary, child, { endpoint: 'nameless' }], {
      scope: { req, agent: primary },
      read,
    });

    expect(texts.get('primary')).toContain('Own private notes');
    expect(texts.get('child')).toContain('Sent with the turn');
    const [given] = read.mock.calls[0];
    expect(given.agentIds).toEqual(['primary', 'child']);
    expect(given.endpoint).toBe(EModelEndpoint.openAI);
    expect(given.endpointsByAgentId).toEqual(
      new Map([
        ['primary', { endpoint: EModelEndpoint.openAI }],
        ['child', { endpoint: undefined }],
      ]),
    );
    expect(given.sharedAttachments).toBeUndefined();
  });

  it('leaves out a file that was sent with the turn', async () => {
    const texts = await readAgentFiles([child], {
      scope: { req, agent: child },
      turn: { sharedRunAttachmentIds: new Set(['shared']), sharedAttachments: [shared] },
    });

    expect(texts.get('child')).toContain('Own private notes');
    expect(texts.get('child')).not.toContain('Sent with the turn');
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

describe('agent upload extracted-text admission', () => {
  it('rejects an oversized text upload before it becomes a sent attachment', () => {
    expect(() =>
      assertAgentUploadTextLimits({
        endpoint: 'agents',
        messageAttachment: true,
        text: '123456',
        req: { config: { fileConfig: { fileContextCharLimit: 5 } } },
      }),
    ).toThrow(expect.objectContaining({ code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED', status: 413 }));
  });
  it('keeps supported uploads and tool-only/agent-setup routes unchanged', () => {
    for (const input of [
      { endpoint: 'agents', messageAttachment: true, text: '123' },
      { endpoint: 'agents', messageAttachment: false, text: '123456' },
      { endpoint: 'openAI', messageAttachment: true, text: '123456' },
    ]) {
      expect(() =>
        assertAgentUploadTextLimits({
          ...input,
          req: { config: { fileConfig: { fileContextCharLimit: 5 } } },
        }),
      ).not.toThrow();
    }
  });
});

describe('rejected attachment snapshots', () => {
  it('carries the attempted file ids through persisted and streaming errors', () => {
    let caught: unknown;
    try {
      assertAgentAttachmentLimits({
        attachments: [{ file_id: 'prior-upload', text: '123456', source: FileSources.text }],
        fileConfig: { fileContextCharLimit: 5 },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ rejectedFileIds: ['prior-upload'] });
    expect(JSON.parse(serializeAttachmentRejection(caught))).toMatchObject({
      code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
      rejectedFileIds: ['prior-upload'],
    });
  });
  it('does not expose unexpected exceptions', () => {
    expect(serializeAttachmentRejection(new Error('private payload'))).not.toContain(
      'private payload',
    );
  });
});
