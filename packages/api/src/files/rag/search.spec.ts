import { Tools } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import { executeFileSearchQuery, toSearchFile } from './search';
import { selectFileCitationSources } from '../citations';
import { markProjectFile } from './owner';

type SearchInput = Parameters<typeof toSearchFile>[0];
type Hit = [
  { page_content: string; metadata: { source: string; page?: number; user_id?: string } },
  number,
];

function search(
  files: { file_id: string; filename?: string }[],
  hits: Record<string, Hit[] | Error>,
) {
  const post = async (_url: string, body: { file_id: string }) => {
    const data = hits[body.file_id] ?? [];
    if (data instanceof Error) throw data;
    return { data };
  };
  return executeFileSearchQuery({
    query: 'termination clause',
    userId: 'user-1',
    files,
    fileCitations: true,
    ragApiUrl: 'http://rag',
    httpClient: { post } as never,
    generateToken: () => 'token',
    logAxiosError: jest.fn(),
    selectFileCitationSources,
    logger: { debug: jest.fn() },
  });
}

const hit = (source: string, distance: number, content = 'Passage'): Hit => [
  { page_content: content, metadata: { source } },
  distance,
];

describe('executeFileSearchQuery result names', () => {
  it('names a provisioned file after its record, not the temp copy', async () => {
    const [output, artifact] = await search([{ file_id: 'file-a', filename: 'Contract.pdf' }], {
      'file-a': [hit('/tmp/uploads/provision-file-a-9f2c1e_a1b2.pdf', 0.1)],
    });

    expect(output).toContain('File: Contract.pdf');
    expect(output).toContain('(Contract.pdf)');
    expect(output).not.toContain('provision-');
    expect(artifact?.[Tools.file_search].sources[0]).toMatchObject({
      fileId: 'file-a',
      fileName: 'Contract.pdf',
    });
  });

  it('keeps the RAG source name when the record has no filename', async () => {
    const [output, artifact] = await search([{ file_id: 'file-a' }], {
      'file-a': [hit('/uploads/user-1/report.docx', 0.2)],
    });

    expect(output).toContain('File: report.docx');
    expect(artifact?.[Tools.file_search].sources[0].fileName).toBe('report.docx');
  });

  it('keeps distinct RAG source names when two searched files share a name', async () => {
    const [output, artifact] = await search(
      [
        { file_id: 'file-a', filename: 'Contract.pdf' },
        { file_id: 'file-b', filename: 'contract.pdf' },
        { file_id: 'file-c', filename: 'Notes.txt' },
      ],
      {
        'file-a': [hit('/uploads/file-a__Contract.pdf', 0.1)],
        'file-b': [hit('/tmp/provision-file-b-77aa.pdf', 0.2)],
        'file-c': [hit('/tmp/provision-file-c-88bb.txt', 0.3)],
      },
    );

    const names = artifact?.[Tools.file_search].sources.map((source) => source.fileName);
    expect(names).toEqual(['file-a__Contract.pdf', 'provision-file-b-77aa.pdf', 'Notes.txt']);
    expect(output).toContain('File: Notes.txt');
  });

  it('treats one file listed twice as a single name', async () => {
    const [, artifact] = await search(
      [
        { file_id: 'file-a', filename: 'Contract.pdf' },
        { file_id: 'file-a', filename: 'Contract.pdf' },
      ],
      { 'file-a': [hit('/tmp/provision-file-a-1.pdf', 0.1)] },
    );

    const names = artifact?.[Tools.file_search].sources.map((source) => source.fileName);
    expect(names).toEqual(['Contract.pdf']);
  });
});

/** The same chunk as RAG returns it from one stored copy of a file. */
const copy = (owner: string, distance: number, content: string, page?: number): Hit => [
  {
    page_content: content,
    metadata: { source: `/app/uploads/${owner}/contract.pdf`, user_id: owner, page },
  },
  distance,
];

describe('executeFileSearchQuery stored copies', () => {
  it('names a failed file once and keeps the other file’s citation and page', async () => {
    const missing = { file_id: 'missing', filename: 'missing.pdf' };
    const [output, artifact] = await search(
      [missing, missing, { file_id: 'good', filename: 'good.pdf' }],
      { missing: new Error('internal detail'), good: [copy('user-1', 0.1, 'Found passage', 2)] },
    );

    expect(output).toContain('turn0file0 (good.pdf)');
    expect(output).toContain('Found passage');
    const [passage, notice] = output.split('\n---\n');
    expect(passage).not.toContain('missing.pdf');
    expect(notice).toBe(
      'Note: These files could not be searched: "missing.pdf". The result covers the other files only.',
    );
    expect(output).not.toContain('internal detail');
    expect(artifact?.file_search.sources).toMatchObject([{ fileId: 'good', pages: [3] }]);
  });

  it("lists a passage once when RAG returns the user's copy beside the agent's", async () => {
    const [output, artifact] = await search([{ file_id: 'file-a', filename: 'Contract.pdf' }], {
      'file-a': [
        copy('agent-1', 0.1, 'Either party may terminate.'),
        copy('user-1', 0.1, 'Either party may terminate.'),
        copy('agent-1', 0.2, 'Notice is 30 days.'),
        copy('user-1', 0.2, 'Notice is 30 days.'),
      ],
    });

    const contents = artifact?.[Tools.file_search].sources.map((source) => source.content);
    expect(contents).toEqual(['Either party may terminate.', 'Notice is 30 days.']);
    expect(output.match(/Either party may terminate\./g)).toHaveLength(1);
    expect(output).toContain('\\ue202turn0file1');
    expect(output).not.toContain('\\ue202turn0file2');
  });

  it('lists a passage once when one namespace holds the file twice', async () => {
    const [, artifact] = await search([{ file_id: 'file-a', filename: 'Contract.pdf' }], {
      'file-a': [
        copy('agent-1', 0.1, 'Either party may terminate.', 0),
        copy('agent-1', 0.1, 'Either party may terminate.', 0),
      ],
    });

    expect(artifact?.[Tools.file_search].sources).toEqual([
      expect.objectContaining({ content: 'Either party may terminate.', pages: [1] }),
    ]);
  });

  it("keeps the closest copy's relevance", async () => {
    const [, artifact] = await search([{ file_id: 'file-a', filename: 'Contract.pdf' }], {
      'file-a': [
        copy('user-1', 0.3, 'Either party may terminate.'),
        copy('agent-1', 0.1, 'Either party may terminate.'),
      ],
    });

    const sources = artifact?.[Tools.file_search].sources;
    expect(sources).toHaveLength(1);
    expect(sources?.[0].relevance).toBeCloseTo(0.9);
  });

  it('keeps the same text on two pages of a file, and in two files', async () => {
    const [, artifact] = await search(
      [
        { file_id: 'file-a', filename: 'Contract.pdf' },
        { file_id: 'file-b', filename: 'Addendum.pdf' },
      ],
      {
        'file-a': [
          copy('agent-1', 0.1, 'Confidential.', 0),
          copy('agent-1', 0.2, 'Confidential.', 3),
        ],
        'file-b': [copy('agent-1', 0.3, 'Confidential.', 0)],
      },
    );

    const found = artifact?.[Tools.file_search].sources.map((source) => [
      source.fileId,
      source.pages,
    ]);
    expect(found).toEqual([
      ['file-a', [1]],
      ['file-a', [4]],
      ['file-b', [1]],
    ]);
  });

  it('fills the ten results with distinct passages', async () => {
    const twice = (file: string, count: number, from: number) =>
      Array.from({ length: count }, (_value, index) => {
        const content = `${file} passage ${index}`;
        const distance = from + index / 100;
        return [copy('agent-1', distance, content), copy('user-1', distance, content)];
      }).flat();
    const [, artifact] = await search(
      [
        { file_id: 'file-a', filename: 'Contract.pdf' },
        { file_id: 'file-b', filename: 'Addendum.pdf' },
      ],
      { 'file-a': twice('file-a', 6, 0.1), 'file-b': twice('file-b', 6, 0.15) },
    );

    const contents = artifact?.[Tools.file_search].sources.map((source) => source.content);
    expect(contents).toHaveLength(10);
    expect(new Set(contents).size).toBe(10);
  });
});

describe('whose namespace a file is searched in', () => {
  const projectFile = (user: string): TFile => ({
    file_id: 'shared',
    user,
    filename: 'shared.txt',
    filepath: '/uploads/shared.txt',
    object: 'file',
    type: 'text/plain',
    bytes: 1,
    usage: 0,
    embedded: true,
  });

  /**
   * Runs a search as `user-1` and returns the bodies sent to the RAG API. Each request's token
   * must name the same `entity_id` as its body, or none when the body has none.
   */
  async function bodies(
    file: SearchInput | SearchInput[],
    found: Hit[][],
    agent: boolean | string[] = false,
  ) {
    const files = Array.isArray(file) ? file : [file];
    const agentIds = agent === true ? files.map(({ file_id }) => file_id) : agent || [];
    const post = jest.fn();
    for (const data of found) post.mockResolvedValueOnce({ data });
    const [output] = await executeFileSearchQuery({
      query: 'q',
      userId: 'user-1',
      files: files.map((item) => toSearchFile(item, new Set(agentIds))),
      entity_id: 'agent_1',
      fileCitations: false,
      ragApiUrl: 'http://rag',
      httpClient: { post } as never,
      generateToken: (userId, entityId) => `${userId} for ${entityId ?? 'nobody'}`,
      logAxiosError: jest.fn(),
      selectFileCitationSources,
      logger: { debug: jest.fn() },
    });
    for (const [, body, { headers }] of post.mock.calls) {
      expect(headers.Authorization).toBe(`Bearer user-1 for ${body.entity_id ?? 'nobody'}`);
    }
    return { sent: post.mock.calls.map(([, body]) => body), output };
  }

  it('is that of the person who added a project file', async () => {
    const { sent } = await bodies(markProjectFile(projectFile('user-2')), [[hit('a.txt', 0.1)]]);
    expect(sent).toEqual([{ file_id: 'shared', query: 'q', k: 5, entity_id: 'user-2' }]);
  });

  it('falls back to the caller once, for a RAG API that lets entity_id replace the caller', async () => {
    const { sent, output } = await bodies(markProjectFile(projectFile('user-2')), [
      [],
      [hit('a.txt', 0.1)],
    ]);
    expect(sent).toEqual([
      { file_id: 'shared', query: 'q', k: 5, entity_id: 'user-2' },
      { file_id: 'shared', query: 'q', k: 5 },
    ]);
    expect(output).toContain('Passage');
  });

  it('gives files with different owners a token each, in one search', async () => {
    const files = [
      markProjectFile({ ...projectFile('user-2'), file_id: 'theirs' }),
      { ...projectFile('user-1'), file_id: 'own' },
      { ...projectFile('user-3'), file_id: 'agents' },
    ];
    const { sent } = await bodies(files, [[copy('user-2', 0.1, 'Theirs.')], [], []], ['agents']);
    expect(sent.map(({ file_id, entity_id }) => [file_id, entity_id])).toEqual([
      ['theirs', 'user-2'],
      ['own', undefined],
      ['agents', 'agent_1'],
    ]);
  });

  it('leaves out a file of the caller, or of a third person, with the same id', async () => {
    const { sent, output } = await bodies(markProjectFile(projectFile('user-2')), [
      [
        copy('user-1', 0.1, 'Text of the caller.'),
        copy('user-2', 0.2, 'Text of the project.'),
        copy('user-3', 0.3, 'Text of a stranger.'),
      ],
    ]);
    expect(sent).toHaveLength(1);
    expect(output).toContain('Text of the project.');
    expect(output).not.toContain('Text of the caller.');
    expect(output).not.toContain('Text of a stranger.');
  });

  it('finds nothing rather than a file of the caller with the same id', async () => {
    const own = [copy('user-1', 0.1, 'Text of the caller.')];
    const { sent, output } = await bodies(markProjectFile(projectFile('user-2')), [own, own]);
    expect(sent).toHaveLength(2);
    expect(output).not.toContain('Text of the caller.');
  });

  it('keeps what a RAG API without a signing key stored as public', async () => {
    const { output } = await bodies(markProjectFile(projectFile('user-2')), [
      [],
      [copy('public', 0.1, 'Text of the project.')],
    ]);
    expect(output).toContain('Text of the project.');
  });

  it('is the own one for a project file the caller added', async () => {
    const { sent } = await bodies(markProjectFile(projectFile('user-1')), [[]]);
    expect(sent).toEqual([{ file_id: 'shared', query: 'q', k: 5 }]);
  });

  it('is never that of another person for a file no project brought in', async () => {
    const claims = {
      ...projectFile('user-2'),
      owner: 'user-2',
      entity_id: 'user-2',
      PROJECT_FILE_OWNER: 'user-2',
      'Symbol(projectFileOwner)': 'user-2',
    };
    expect((await bodies(claims, [[]])).sent).toEqual([{ file_id: 'shared', query: 'q', k: 5 }]);
    const copied = JSON.parse(JSON.stringify(markProjectFile(projectFile('user-2'))));
    expect((await bodies(copied, [[]])).sent).toEqual([{ file_id: 'shared', query: 'q', k: 5 }]);
  });

  it('stays that of the agent for an agent file', async () => {
    const { sent } = await bodies(markProjectFile(projectFile('user-2')), [[]], true);
    expect(sent).toEqual([{ file_id: 'shared', query: 'q', k: 5, entity_id: 'agent_1' }]);
  });
});

describe('a stopped run', () => {
  it('ends the requests of its search and logs no failure for them', async () => {
    const controller = new AbortController();
    const logAxiosError = jest.fn();
    const post = jest.fn(
      (_url: string, _body: object, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const searched = executeFileSearchQuery({
      query: 'termination clause',
      userId: 'user-1',
      files: [{ file_id: 'file-a' }],
      fileCitations: false,
      ragApiUrl: 'http://rag',
      signal: controller.signal,
      httpClient: { post } as never,
      generateToken: () => 'token',
      logAxiosError,
      selectFileCitationSources,
      logger: { debug: jest.fn() },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(post).toHaveBeenCalledTimes(1);
    controller.abort(new Error('stopped'));
    await expect(searched).rejects.toThrow('stopped');
    expect(logAxiosError).not.toHaveBeenCalled();
  });
});
