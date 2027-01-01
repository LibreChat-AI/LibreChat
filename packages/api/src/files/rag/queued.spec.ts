import { EToolResources, Tools } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { FileSearchAgent } from './queued';
import {
  EMPTY_FILE_SEARCH_CONTEXT,
  FILE_SEARCH_CONTEXT_HEADER,
  formatFileSearchContext,
  prepareQueuedFileSearchContext,
} from './queued';

const makeFile = (overrides: Partial<TFile> = {}): TFile =>
  ({
    user: 'user-1',
    file_id: 'file-1',
    filename: 'deck.pptx',
    filepath: '/uploads/deck.pptx',
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    bytes: 4096,
    object: 'file',
    usage: 0,
    embedded: false,
    ...overrides,
  }) as TFile;

const makeAgent = (overrides: Partial<FileSearchAgent> = {}): FileSearchAgent => ({
  fileConsumers: { executeCode: false, fileSearch: true },
  provisionState: {
    codeEnvFiles: [],
    vectorDBFiles: [makeFile()],
    aliveFileIds: new Set(),
    agentScopedFileIds: new Set(),
  },
  dynamicToolContextMap: {
    [Tools.file_search]: EMPTY_FILE_SEARCH_CONTEXT,
  },
  ...overrides,
});

describe('formatFileSearchContext', () => {
  it('discourages empty searches without denying attachments delivered outside file_search', () => {
    const note = formatFileSearchContext([], new Set());
    expect(note).toContain('Do not call file_search');
    expect(note).not.toMatch(/no files are currently loaded|upload/i);
    expect(formatFileSearchContext([null, undefined], new Set())).toBe(note);
  });

  it('formats agent-scoped files without the user-attachment suffix and skips leading nulls', () => {
    const agentFile = makeFile({ file_id: 'agent-doc', filename: 'handbook.pdf' });
    const userFile = makeFile({ file_id: 'user-doc', filename: 'deck.pptx' });
    const unnamedFile = makeFile({ file_id: 'unnamed-doc', filename: '' });

    expect(
      formatFileSearchContext([null, agentFile, userFile, unnamedFile], new Set(['agent-doc'])),
    ).toBe(
      `${FILE_SEARCH_CONTEXT_HEADER}\n\t- handbook.pdf\n\t- deck.pptx (attached by user)\n\t- unnamed-doc (attached by user)`,
    );
  });
});

describe('prepareQueuedFileSearchContext', () => {
  it('replaces the empty-state prompt with queued user attachments', () => {
    const agent = makeAgent();
    const updated = prepareQueuedFileSearchContext(agent);

    expect(updated).toBe(`${FILE_SEARCH_CONTEXT_HEADER}\n\t- deck.pptx (attached by user)`);
    expect(agent.dynamicToolContextMap?.[Tools.file_search]).toBe(updated);
    expect(updated).toBe(formatFileSearchContext([makeFile()], new Set()));
  });

  it('appends queued attachments to already-primed agent files without duplicating primed ids', () => {
    const primedAgentFile = makeFile({ file_id: 'agent-1', filename: 'handbook.pdf' });
    const primedProjectFile = makeFile({ file_id: 'proj-1', filename: 'spec.pdf' });
    const queuedUserFile = makeFile({ file_id: 'pptx-1', filename: 'deck.pptx' });
    const agent = makeAgent({
      tool_resources: {
        [EToolResources.file_search]: {
          file_ids: ['agent-1'],
          files: [primedProjectFile],
        },
      },
      provisionState: {
        codeEnvFiles: [],
        vectorDBFiles: [primedAgentFile, primedProjectFile, queuedUserFile, queuedUserFile],
        aliveFileIds: new Set(),
        agentScopedFileIds: new Set(['agent-1']),
      },
      dynamicToolContextMap: {
        [Tools.file_search]: formatFileSearchContext(
          [primedAgentFile, primedProjectFile],
          new Set(['agent-1']),
        ),
      },
    });

    const updated = prepareQueuedFileSearchContext(agent);

    expect(updated).toBe(
      `${FILE_SEARCH_CONTEXT_HEADER}\n\t- handbook.pdf\n\t- spec.pdf (attached by user)\n\t- deck.pptx (attached by user)`,
    );
  });

  it('omits the user-attachment suffix for queued agent-scoped files', () => {
    const agentContextFile = makeFile({ file_id: 'ctx-1', filename: 'policy.pdf' });
    const agent = makeAgent({
      provisionState: {
        codeEnvFiles: [],
        vectorDBFiles: [agentContextFile],
        aliveFileIds: new Set(),
        agentScopedFileIds: new Set(['ctx-1']),
      },
    });

    expect(prepareQueuedFileSearchContext(agent)).toBe(
      `${FILE_SEARCH_CONTEXT_HEADER}\n\t- policy.pdf`,
    );
  });

  it('does not modify context when file_search is inactive or no unprimed files are queued', () => {
    const disabled = makeAgent({ fileConsumers: { executeCode: false, fileSearch: false } });
    expect(prepareQueuedFileSearchContext(disabled)).toBeUndefined();
    expect(disabled.dynamicToolContextMap?.[Tools.file_search]).toBe(EMPTY_FILE_SEARCH_CONTEXT);

    const alreadyPrimed = makeAgent({
      tool_resources: { [EToolResources.file_search]: { file_ids: ['file-1'] } },
    });
    expect(prepareQueuedFileSearchContext(alreadyPrimed)).toBeUndefined();
    expect(alreadyPrimed.dynamicToolContextMap?.[Tools.file_search]).toBe(
      EMPTY_FILE_SEARCH_CONTEXT,
    );

    const empty = makeAgent({
      provisionState: {
        codeEnvFiles: [],
        vectorDBFiles: [],
        aliveFileIds: new Set(),
        agentScopedFileIds: new Set(),
      },
    });
    expect(prepareQueuedFileSearchContext(empty)).toBeUndefined();
  });
});
