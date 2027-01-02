import { FileContext, PermissionBits } from 'librechat-data-provider';
import type { AxiosRequestConfig } from 'axios';
import { createRagContextHandlers } from './context';

const req: { user: { id: string }; config?: { timeouts?: { ragMs?: number } } } = {
  user: { id: 'user-1' },
};
const files = ['a.pdf', 'b.pdf', 'c.pdf'].map((filename, index) => ({
  file_id: `file-${index}`,
  filename,
  type: 'application/pdf',
  embedded: true,
}));

function setup(
  userMessageContent?: string,
  fullContextSetting?: string,
  ragApiUrl = 'http://rag',
  request = req,
) {
  const httpClient = {
    get: jest.fn().mockResolvedValue({ data: 'whole document' }),
    post: jest.fn().mockResolvedValue({ data: [[{ page_content: 'Relevant excerpt' }, 0.1]] }),
  };
  const generateToken = jest.fn(() => 'signed-token');
  const isEnabled = jest.fn((setting?: string | boolean | null) => setting === 'true');
  const logAxiosError = jest.fn(() => 'logged');
  const handlers = createRagContextHandlers({
    req: request,
    userMessageContent,
    ragApiUrl,
    fullContextSetting,
    httpClient,
    generateToken,
    isEnabled,
    logAxiosError,
    getAgents: jest.fn(async () => []),
    getResourcePermissionsMap: jest.fn(async () => new Map()),
  });
  return { handlers, httpClient, generateToken, isEnabled, logAxiosError };
}

describe('legacy RAG context', () => {
  it.each(['', ' ', '\t\n ', undefined])(
    'skips searches for a blank message (%j), even across several files',
    async (text) => {
      const { handlers, httpClient } = setup(text);
      for (const file of files) {
        await handlers?.processFile(file);
      }
      expect(await handlers?.createContext()).toBe('');
      expect(httpClient.post).not.toHaveBeenCalled();
      expect(httpClient.get).not.toHaveBeenCalled();
    },
  );

  it('retains the original query and formats valid search results', async () => {
    const { handlers, httpClient } = setup('  what is the deadline?  ');
    await handlers?.processFile(files[0]);
    await handlers?.processFile(files[0]);
    expect(await handlers?.createContext()).toContain('Relevant excerpt');
    expect(httpClient.post).toHaveBeenCalledTimes(1);
    expect(httpClient.post).toHaveBeenCalledWith(
      'http://rag/query',
      { file_id: 'file-0', query: '  what is the deadline?  ', k: 4 },
      {
        headers: { Authorization: 'Bearer signed-token', 'Content-Type': 'application/json' },
        timeout: 30_000,
        signal: expect.any(AbortSignal),
        timeoutErrorMessage: expect.any(String),
      },
    );
  });

  it('bounds RAG queries by the configured timeout', async () => {
    const { handlers, httpClient } = setup('deadline?', undefined, 'http://rag', {
      ...req,
      config: { timeouts: { ragMs: 5_000 } },
    });
    await handlers?.processFile(files[0]);
    await handlers?.createContext();
    expect(httpClient.post.mock.calls[0][2]).toMatchObject({ timeout: 5_000 });
  });

  it('continues to fetch the full document for a blank message in full-context mode', async () => {
    const { handlers, httpClient } = setup('', 'true');
    await handlers?.processFile(files[0]);
    expect(await handlers?.createContext()).toContain('whole document');
    expect(httpClient.post).not.toHaveBeenCalled();
    expect(httpClient.get).toHaveBeenCalledWith('http://rag/documents/file-0/context', {
      headers: { Authorization: 'Bearer signed-token' },
      timeout: 30_000,
      signal: expect.any(AbortSignal),
      timeoutErrorMessage: expect.any(String),
    });
  });

  it('does nothing when RAG is disabled, without looking at the request', () => {
    const { handlers, generateToken, isEnabled } = setup('', 'true', '');
    expect(handlers).toBeUndefined();
    expect(generateToken).not.toHaveBeenCalled();
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it('preserves failed-request behavior for a nonblank query', async () => {
    const { handlers, httpClient, logAxiosError } = setup('question');
    const failure = new Error('backend unavailable');
    httpClient.post.mockRejectedValueOnce(failure);
    await handlers?.processFile(files[0]);
    await expect(handlers?.createContext()).rejects.toBe(failure);
    expect(logAxiosError).toHaveBeenCalledWith({
      message: 'Error creating context',
      error: failure,
    });
  });
});

describe('whole files one by one', () => {
  it('gives the text of each and why one could not be read', async () => {
    const { handlers, httpClient, logAxiosError } = setup('', 'true');
    const error = new Error('backend unavailable');
    httpClient.get
      .mockResolvedValueOnce({ data: 'First text' })
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ data: 'Third text' });
    for (const file of files) await handlers?.processFile(file);
    const found = await handlers?.retrieve();
    expect(found).toMatchObject({
      text: expect.stringMatching(/^The user has attached 2 files [^]*First text[^]*Third text/),
      fileIds: ['file-0', 'file-1', 'file-2'],
      files: [
        {
          id: 'file-0',
          text: expect.stringMatching(/^The user has attached a file [^]*First text/),
        },
        { id: 'file-1', error },
        { id: 'file-2', text: expect.stringContaining('Third text') },
      ],
    });
    expect(found?.files?.[0]).not.toMatchObject({ text: expect.stringContaining('Third text') });
    expect(logAxiosError).toHaveBeenCalledTimes(1);
  });

  it('says the same of one file as the whole prompt does', async () => {
    const { handlers } = setup('', 'true');
    await handlers?.processFile(files[0]);
    const whole = await handlers?.createContext();
    const text = whole?.trim();
    expect(await handlers?.retrieve()).toMatchObject({ text: whole, files: [{ text }] });
  });

  it('gives passages as one text', async () => {
    const { handlers } = setup('question');
    await handlers?.processFile(files[0]);
    const text = await handlers?.createContext();
    expect(await handlers?.retrieve()).toEqual({ text, fileIds: ['file-0'] });
  });
});

describe('legacy RAG context for files embedded under an agent', () => {
  interface Store {
    /** Who holds each file's vectors. */
    owners: Record<string, string[]>;
    /** Which agents list each file in File Search, by agent id. */
    listings?: Record<string, string[]>;
    /** The agents the user may view. */
    viewable?: string[];
    /** Whether a full document outside the scope is a 404, as on RAG main, or an empty 200. */
    missingIs404?: boolean;
  }

  const agentFile = (file_id: string, embeddedEntities?: string[]) => ({
    file_id,
    filename: `${file_id}.pdf`,
    type: 'application/pdf',
    embedded: true,
    context: FileContext.agents,
    ...(embeddedEntities && { metadata: { embeddedEntities } }),
  });
  const httpError = (status: number) =>
    Object.assign(new Error(`status ${status}`), { response: { status } });

  /** A RAG API that reads the token: it answers from the user's scope and the entity it names. */
  function setupStore(
    { owners, listings = {}, viewable = [], missingIs404 }: Store,
    fullContextSetting?: string,
  ) {
    const requests: Array<{ file_id: string; entity_id?: string }> = [];
    const answers = (file_id: string, entity_id?: string, config?: AxiosRequestConfig) => {
      requests.push({ file_id, entity_id });
      const [user, named] = String(config?.headers?.Authorization)
        .replace('Bearer ', '')
        .split('|');
      if (named !== (entity_id ?? '')) {
        throw httpError(403);
      }
      return (owners[file_id] ?? []).some((owner) => owner === user || owner === entity_id);
    };
    const httpClient = {
      get: jest.fn().mockImplementation(async (url: string, config?: AxiosRequestConfig) => {
        const file_id = url.split('/').slice(-2)[0];
        if (answers(file_id, config?.params?.entity_id, config)) {
          return { data: `text of ${file_id}` };
        }
        if (missingIs404) {
          throw httpError(404);
        }
        return { data: '' };
      }),
      post: jest
        .fn()
        .mockImplementation(
          async (
            _url: string,
            body: { file_id: string; entity_id?: string },
            config?: AxiosRequestConfig,
          ) => ({
            data: answers(body.file_id, body.entity_id, config)
              ? [[{ page_content: `text of ${body.file_id}` }, 0.1]]
              : [],
          }),
        ),
    };
    const getAgents = jest.fn(async () =>
      Object.entries(listings).map(([id, file_ids]) => ({
        _id: `${id}-row`,
        id,
        author: 'someone-else',
        tool_resources: { file_search: { file_ids } },
      })),
    );
    const getResourcePermissionsMap = jest.fn(
      async () => new Map(viewable.map((id) => [`${id}-row`, PermissionBits.VIEW as number])),
    );
    const handlers = createRagContextHandlers({
      req,
      userMessageContent: 'what does it say?',
      ragApiUrl: 'http://rag',
      fullContextSetting,
      httpClient,
      generateToken: (userId, entityId) => `${userId}|${entityId ?? ''}`,
      isEnabled: (setting?: string | boolean | null) => setting === 'true',
      logAxiosError: jest.fn(() => 'logged'),
      getAgents,
      getResourcePermissionsMap,
    });
    const read = async (...attached: Array<ReturnType<typeof agentFile>>) => {
      await Promise.all(attached.map((file) => handlers?.processFile(file)));
      return handlers?.createContext();
    };
    return { read, requests, httpClient, getAgents, getResourcePermissionsMap };
  }

  it.each([undefined, 'true'])(
    'reads a file of an agent the user can view (full context: %s)',
    async (fullContext) => {
      const { read, requests } = setupStore(
        { owners: { f1: ['agent_a'] }, listings: { agent_a: ['f1'] }, viewable: ['agent_a'] },
        fullContext,
      );
      expect(await read(agentFile('f1', ['agent_a']))).toContain('text of f1');
      expect(requests).toEqual([{ file_id: 'f1', entity_id: 'agent_a' }]);
    },
  );

  it.each([
    ['the user cannot view', { listings: { agent_a: ['f1'] }, viewable: [] }],
    ['no longer lists the file', { listings: {}, viewable: ['agent_a'] }],
  ])('names no agent that %s, even one recorded on the file', async (_case, store) => {
    const { read, requests } = setupStore({ owners: { f1: ['agent_a'] }, ...store });
    expect(await read(agentFile('f1', ['agent_a']))).not.toContain('text of f1');
    expect(requests).toEqual([{ file_id: 'f1', entity_id: undefined }]);
  });

  it.each(['getAgents', 'getResourcePermissionsMap'] as const)(
    'asks nothing of the RAG API when %s fails',
    async (dependency) => {
      const { read, requests, ...deps } = setupStore({
        owners: { f1: ['agent_a'] },
        listings: { agent_a: ['f1'] },
        viewable: ['agent_a'],
      });
      const failure = new Error('database down');
      deps[dependency].mockRejectedValueOnce(failure);
      await expect(read(agentFile('f1', ['agent_a']))).rejects.toBe(failure);
      expect(requests).toEqual([]);
    },
  );

  it('signs each file of a message for its own agent', async () => {
    const { read, requests } = setupStore({
      owners: { f1: ['agent_a'], f2: ['agent_b'], f3: ['agent_c'] },
      listings: { agent_a: ['f1'], agent_b: ['f2'], agent_c: ['f3'] },
      viewable: ['agent_a', 'agent_b'],
    });
    const context = await read(agentFile('f1'), agentFile('f2'), agentFile('f3'));
    expect(context).toContain('text of f1');
    expect(context).toContain('text of f2');
    expect(context).not.toContain('text of f3');
    expect(requests).toEqual([
      { file_id: 'f1', entity_id: 'agent_a' },
      { file_id: 'f2', entity_id: 'agent_b' },
      { file_id: 'f3', entity_id: undefined },
    ]);
  });

  it("reads the user's own file as before, without looking for agents", async () => {
    const { read, requests, getAgents } = setupStore({ owners: { f1: [req.user.id] } });
    expect(await read({ ...agentFile('f1'), context: FileContext.message_attachment })).toContain(
      'text of f1',
    );
    expect(requests).toEqual([{ file_id: 'f1', entity_id: undefined }]);
    expect(getAgents).not.toHaveBeenCalled();
  });

  it("reads the user's own copy of an agent file without looking for the agent", async () => {
    const { read, requests, getAgents } = setupStore({
      owners: { f1: ['agent_a', req.user.id] },
      listings: { agent_a: ['f1'] },
      viewable: ['agent_a'],
    });
    expect(await read(agentFile('f1', ['agent_a', req.user.id]))).toContain('text of f1');
    expect(requests).toEqual([{ file_id: 'f1', entity_id: undefined }]);
    expect(getAgents).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'moves on from an agent that lists the file without holding its vectors (404: %s)',
    async (missingIs404) => {
      const { read, requests } = setupStore(
        {
          owners: { f1: ['agent_b'] },
          listings: { agent_a: ['f1'], agent_b: ['f1'] },
          viewable: ['agent_a', 'agent_b'],
          missingIs404,
        },
        'true',
      );
      expect(await read(agentFile('f1'))).toContain('text of f1');
      expect(requests.map(({ entity_id }) => entity_id)).toEqual(['agent_a', 'agent_b']);
    },
  );

  it('raises a failed request at once instead of asking every scope', async () => {
    const { read, httpClient } = setupStore({
      owners: { f1: ['agent_a'] },
      listings: { agent_a: ['f1'] },
      viewable: ['agent_a'],
    });
    const failure = httpError(503);
    httpClient.post.mockRejectedValue(failure);
    await expect(read(agentFile('f1'))).rejects.toBe(failure);
    expect(httpClient.post).toHaveBeenCalledTimes(1);
  });
});
