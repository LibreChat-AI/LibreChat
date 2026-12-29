import { Readable } from 'node:stream';
import fetch, { Response } from 'node-fetch';
import type { InputItem } from '../responses/types';
import type { FileInputHost } from './documents';
import type { ServerRequest } from '~/types';
import {
  loadForegroundResponseHistory,
  saveForegroundResponseInputs,
} from '../responses/foreground';
import { createKeylessText, createTestText } from '~/protection/private/keys.helper';
import { buildResponseInputChain } from '../responses/persistence';
import { convertInputToMessages } from '../responses/service';
import { prepareStoredResponseFileTurn } from './fileReplay';

jest.mock('node-fetch', () => ({
  ...jest.requireActual('node-fetch'),
  __esModule: true,
  default: jest.fn(),
}));
const request = {
  config: { fileConfig: { remoteDocumentOrigins: ['https://files.example'] } },
} as unknown as ServerRequest;
const owner = { userId: 'owner', tenantId: 'tenant' };
const provider = { provider: 'anthropic', endpoint: 'anthropic' };
const uploaded = {
  file_id: 'owned',
  bytes: 5,
  source: 'local',
  filepath: 'note.txt',
  type: 'text/plain',
  filename: 'note.txt',
};
const text = { type: 'input_text' as const, text: 'before' };
const inline = {
  type: 'input_file' as const,
  filename: 'inline.txt',
  file_data: 'data:text/plain;base64,aGVsbG8=',
};
const fileId = { type: 'input_file' as const, file_id: 'owned' };
const url = {
  type: 'input_file' as const,
  file_url: 'https://files.example/a',
  filename: 'remote.txt',
};
const getOwnedFiles = jest.fn();
const stream = jest.fn();
const host: FileInputHost = {
  getOwnerText: (userId) =>
    createTestText('responses', userId === 'owner' ? {} : { own: Buffer.alloc(32, 0x11) }),
  req: request,
  principal: owner,
  primaryConfig: provider,
  recipients: [provider],
  getOwnedFiles,
  getStrategyFunctions: () => ({ getDownloadStream: stream }),
};
const network = jest.mocked(fetch);
beforeEach(() => {
  jest.clearAllMocks();
  getOwnedFiles.mockResolvedValue([uploaded]);
  stream.mockImplementation(async () => Readable.from(['works']));
  network.mockImplementation(
    async () => new Response('remote', { headers: { 'content-type': 'text/plain' } }),
  );
});
async function run(
  input: string | InputItem[],
  history: Awaited<ReturnType<typeof loadForegroundResponseHistory>> = [],
  nextHost = host,
  store = true,
) {
  const submitted = convertInputToMessages(input);
  const { messages: chain } = buildResponseInputChain(submitted, 'parent');
  return prepareStoredResponseFileTurn({
    input,
    submitted,
    chain,
    history,
    host: nextHost,
    store,
    conversationId: 'conversation',
  });
}
async function saved(input: string | InputItem[], nextHost = host) {
  const turn = await run(input, [], nextHost);
  const rows: Record<string, unknown>[] = [];
  await saveForegroundResponseInputs(
    {
      context: { userId: 'owner' },
      conversationId: 'conversation',
      agentId: 'agent',
      messages: turn.messages,
    },
    {
      saveMessage: async (_context, row, options) => {
        rows.push({ ...row, responseFileReplay: options.responseFileReplay });
        return row;
      },
    },
  );
  const getMessages = jest.fn().mockResolvedValue(rows);
  const history = await loadForegroundResponseHistory(
    { conversationId: 'conversation', userId: 'owner' },
    { getMessages },
  );
  const sealed = rows.flatMap((row) => (row.responseFileReplay ? [row.messageId] : []));
  const query = { conversationId: 'conversation', user: 'owner', messageId: { $in: sealed } };
  expect(getMessages.mock.calls.slice(1)).toEqual(
    sealed.length ? [[query, 'messageId expiredAt +responseFileReplay']] : [],
  );
  return { turn, rows, history };
}

it('stores only a sealed source on its canonical row and restores ordered inline, owned and remote content', async () => {
  const { rows, turn, history } = await saved([
    { role: 'user', content: [text, inline, fileId, url] },
  ]);
  const row = rows[0];
  expect(typeof row.responseFileReplay).toBe('string');
  expect(JSON.stringify(row)).not.toMatch(/aGVsbG8=|files\.example\/a/);
  expect(turn.submitted[0]).not.toHaveProperty('responseFileReplay');
  const follow = await run('again', history, host, false);
  expect(follow.previousMessages[0].content).toEqual(turn.submitted[0].content);
  expect(follow.previousMessages[0]).not.toHaveProperty('responseFileReplay');
  expect(getOwnedFiles).toHaveBeenCalledTimes(2);
  expect(stream).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenCalledTimes(2);
  expect(follow.messages[0]).not.toHaveProperty('responseFileReplay');
  // An earlier turn's files count for the size of this one as they did for their own.
  expect(turn.files).toHaveLength(3);
  expect(turn.files.every(({ bytes }) => bytes > 0)).toBe(true);
  expect(follow.files).toEqual(turn.files);
  expect((await run('no files')).files).toEqual([]);
});
it('reads the private sources of the continued branch only', async () => {
  const input = (name: string, parentMessageId: string) => ({
    messageId: `msg_${name}`,
    parentMessageId,
    isCreatedByUser: true,
    isUserSubmitted: true,
    content: [{ type: 'text', text: '[File: a.txt]' }],
    metadata: { responseHasFileReplay: true },
  });
  const answer = (name: string) => ({
    messageId: `resp_${name}`,
    parentMessageId: `msg_${name}`,
    isCreatedByUser: false,
    content: [{ type: 'text', text: 'read' }],
  });
  const rows = [
    input('root', '00000000-0000-0000-0000-000000000000'),
    answer('root'),
    ...['left', 'right'].flatMap((name) => [input(name, 'resp_root'), answer(name)]),
  ];
  const getMessages = jest
    .fn()
    .mockResolvedValueOnce(rows)
    .mockImplementationOnce(async ({ messageId }: { messageId: { $in: string[] } }) =>
      messageId.$in.map((id) => ({ messageId: id, responseFileReplay: `sealed ${id}` })),
    );
  const history = await loadForegroundResponseHistory(
    { conversationId: 'conversation', userId: 'owner', previousResponseId: 'resp_left' },
    { getMessages },
  );
  expect(getMessages).toHaveBeenCalledTimes(2);
  expect(getMessages.mock.calls[0]).toEqual([{ conversationId: 'conversation', user: 'owner' }]);
  expect(getMessages.mock.calls[1][0].messageId).toEqual({ $in: ['msg_root', 'msg_left'] });
  expect(history.map((row) => row.messageId)).toEqual([
    'msg_root',
    'resp_root',
    'msg_left',
    'resp_left',
  ]);
});
it('applies the count allowance to current occurrences and byte limits to the full context', async () => {
  const { history, turn } = await saved([{ role: 'user', content: [fileId] }]);
  const req = {
    config: { fileConfig: { endpoints: { anthropic: { fileLimit: 1, totalSizeLimit: 1 } } } },
  } as unknown as ServerRequest;
  const limited = { ...host, req };
  const next = await run([{ role: 'user', content: [{ ...fileId }] }], history, limited, false);
  expect(next.previousMessages[0].content).toEqual(turn.submitted[0].content);
  expect(next.submitted[0].content).toEqual(turn.submitted[0].content);

  getOwnedFiles.mockClear();
  stream.mockClear();
  await expect(
    run([{ role: 'user', content: [{ ...fileId }, { ...fileId }] }], history, limited),
  ).rejects.toMatchObject({ limitType: 'count', observed: 2 });
  expect(getOwnedFiles).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();

  getOwnedFiles.mockResolvedValue([{ ...uploaded, bytes: 600_000 }]);
  await expect(
    run([{ role: 'user', content: [{ ...fileId }] }], history, limited),
  ).rejects.toMatchObject({
    limitType: 'bytes',
    observed: 1_200_000,
  });
  expect(stream).not.toHaveBeenCalled();
});

it('replays multiple prior files under a lower current count ceiling', async () => {
  const { history, turn } = await saved([
    { role: 'user', content: [{ ...inline }, { ...inline }] },
  ]);
  const req = {
    config: { fileConfig: { endpoints: { anthropic: { fileLimit: 1 } } } },
  } as unknown as ServerRequest;
  const next = await run('again', history, { ...host, req });
  expect(next.previousMessages[0].content).toEqual(turn.submitted[0].content);
});
it('restores documents in caller tool outputs at their original positions', async () => {
  const { turn, history } = await saved([
    { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'call',
      output: [text, inline, { type: 'input_text', text: 'after' }],
    },
  ]);
  expect((await run('again', history)).previousMessages[0].content).toEqual(
    turn.submitted[0].content,
  );
});
it('keeps the Responses parts around a restored file and their image detail', async () => {
  const responses = {
    provider: 'openAI',
    endpoint: 'openAI',
    model_parameters: { useResponsesApi: true },
  };
  const native = { ...host, primaryConfig: responses, recipients: [responses] };
  const image = {
    type: 'input_image' as const,
    image_url: 'data:image/png;base64,AAAA',
    detail: 'high' as const,
  };
  const { turn, history } = await saved(
    [
      { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call', output: [text, image, inline, inline] },
    ],
    native,
  );
  expect(turn.submitted[0].content).toEqual([
    expect.objectContaining({
      tool_call: expect.objectContaining({ output: [text, image, inline, inline] }),
    }),
  ]);
  expect((await run('again', history, native)).previousMessages[0].content).toEqual(
    turn.submitted[0].content,
  );
});
it('continues on a model that cannot read files in tool results with the stored filename', async () => {
  const { turn, rows, history } = await saved([
    { role: 'user', content: [inline] },
    { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call', output: [text, fileId] },
  ]);
  const google = { provider: 'google', endpoint: 'google' };
  getOwnedFiles.mockClear();
  const next = await run('again', history, {
    ...host,
    primaryConfig: google,
    recipients: [google],
  });
  expect(next.previousMessages[0].content).toEqual([expect.objectContaining({ type: 'media' })]);
  expect(next.previousMessages[1].content).toEqual(rows[1].content);
  expect(JSON.stringify(rows[1].content)).toContain('[File: unknown]');
  expect(getOwnedFiles).not.toHaveBeenCalled();
  expect((await run('again', history)).previousMessages[1].content).toEqual(
    turn.submitted[1].content,
  );
});
it('stores a turn whose function result holds a file that no agent read', async () => {
  const google = { provider: 'google', endpoint: 'google' };
  const unread = { ...host, primaryConfig: google, recipients: [google] };
  const { rows, history } = await saved(
    [
      { role: 'user', content: [inline] },
      { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call', output: [url] },
    ],
    unread,
  );
  expect(network).not.toHaveBeenCalled();
  expect(rows[0].responseFileReplay).toEqual(expect.any(String));
  expect(rows[1].responseFileReplay).toBeUndefined();
  expect((await run('again', history)).previousMessages[1].content).toEqual(rows[1].content);
});
it('reads a signed URL in a function result for its own turn and never stores it', async () => {
  const signed = { ...url, file_url: 'https://files.example/a?sig=private' };
  const { turn, rows, history } = await saved([
    { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call', output: [signed] },
  ]);
  expect(JSON.stringify(turn.submitted[0].content)).toContain('"data":"remote"');
  expect(rows[0].responseFileReplay).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain('sig=private');
  expect((await run('again', history)).previousMessages[0].content).toEqual(rows[0].content);
});
it('does not store a function-result file that it left out', async () => {
  const broken = { type: 'input_file' as const, filename: 'b.txt', file_data: 'oops' };
  network.mockImplementation(async () => new Response('', { status: 404 }));
  const { turn, rows } = await saved([
    { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call', output: [broken, url] },
  ]);
  expect(JSON.stringify(turn.submitted[0].content)).toContain('[File: b.txt] Left out: ');
  expect(JSON.stringify(turn.submitted[0].content)).toContain(
    'Left out: Document download failed.',
  );
  expect(rows[0].responseFileReplay).toBeUndefined();
  expect(JSON.stringify(rows[0].content)).not.toContain('Left out');
});
it('leaves a stored function-result file out when it is gone, and refuses one that changed', async () => {
  const { history } = await saved([
    { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call', output: [fileId, url] },
  ]);
  getOwnedFiles.mockResolvedValue([]);
  network.mockImplementation(async () => new Response('', { status: 404 }));
  const gone = await run('again', history);
  expect(gone.previousMessages[0].content).toEqual([
    expect.objectContaining({
      tool_call: expect.objectContaining({
        output: [
          { type: 'text', text: '[File: unknown] Left out: File not found.' },
          { type: 'text', text: '[File: remote.txt] Left out: Document download failed.' },
        ],
      }),
    }),
  ]);
  network.mockImplementation(
    async () => new Response('changed', { headers: { 'content-type': 'text/plain' } }),
  );
  await expect(run('again', history)).rejects.toMatchObject({ status: 409 });
});
it.each(['owner', 'message', 'ciphertext'])(
  'rejects a transplanted or tampered sealed source: %s',
  async (change) => {
    const { history } = await saved([{ role: 'user', content: [fileId] }]);
    const altered = history.map((row) => ({ ...row }));
    const user = { ...owner };
    if (change === 'owner') user.userId = 'other';
    if (change === 'message') altered[0].messageId = 'other';
    if (change === 'ciphertext') altered[0].responseFileReplay = 'v2:invalid';
    getOwnedFiles.mockClear();
    await expect(run('again', altered, { ...host, principal: user })).rejects.toMatchObject({
      status: 409,
    });
    expect(getOwnedFiles).not.toHaveBeenCalled();
  },
);
it.each(['deleted', 'expired'])(
  'refuses %s file references before opening storage',
  async (how) => {
    const { history } = await saved([{ role: 'user', content: [fileId] }]);
    getOwnedFiles.mockResolvedValue(
      how === 'deleted' ? [] : [{ ...uploaded, expiredAt: new Date(1) }],
    );
    stream.mockClear();
    await expect(run('again', history)).rejects.toMatchObject({ status: 404 });
    expect(stream).not.toHaveBeenCalled();
  },
);
it('rechecks origin, current opaque-file policy and content fingerprint before provider execution', async () => {
  const { history } = await saved([{ role: 'user', content: [url] }]);
  network.mockClear();
  await expect(
    run('again', history, { ...host, req: { config: {} } as ServerRequest }),
  ).rejects.toMatchObject({ status: 400 });
  expect(network).not.toHaveBeenCalled();
  const req = {
    config: { ...request.config, filters: { files: { pii: { uninspectable: 'block' } } } },
  } as unknown as ServerRequest;
  await expect(run('again', history, { ...host, req })).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
  network.mockImplementation(
    async () => new Response('changed', { headers: { 'content-type': 'text/plain' } }),
  );
  await expect(run('again', history)).rejects.toMatchObject({ status: 409 });
});
it('preserves the placeholder behavior of rows saved without an envelope', async () => {
  const { rows, history } = await saved([{ role: 'user', content: [inline] }]);
  const legacy = history.map(({ responseFileReplay: _, ...row }) => row);
  expect((await run('again', legacy)).previousMessages[0].content).toEqual(rows[0].content);
});

it('requires a host cipher only when persisting or decrypting a file turn', async () => {
  const noCipher = { ...host, getOwnerText: undefined };
  const input = [{ role: 'user' as const, content: [inline] }];
  await expect(run(input, [], noCipher)).rejects.toMatchObject({ status: 503 });
  await expect(run(input, [], noCipher, false)).resolves.toHaveProperty('submitted');
  await expect(run('legacy text', [], noCipher)).resolves.toHaveProperty('messages');
});

it('seals and replays owned input_image.file_id across subsequent turns', async () => {
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const imageRecord = {
    file_id: 'img-owned-1',
    source: 'local',
    filepath: '/images/img-owned-1.png',
    filename: 'chart.png',
    type: 'image/png',
    bytes: pngBytes.length,
  };
  const imageHost = {
    ...host,
    getOwnedFiles: jest.fn(async () => [imageRecord]),
    getStrategyFunctions: jest.fn(() => ({
      getDownloadStream: jest.fn(async () => Readable.from([pngBytes])),
    })),
  };
  const { turn, rows, history } = await saved(
    [{ role: 'user', content: [text, { type: 'input_image', file_id: 'img-owned-1' }] }],
    imageHost,
  );
  expect(rows[0].content).toEqual([
    { type: 'text', text: 'before' },
    { type: 'text', text: '[Image]' },
  ]);
  expect(turn.submitted[0].content).toEqual([
    { type: 'text', text: 'before' },
    {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}`, detail: 'auto' },
    },
  ]);

  const followUp = await run('what color is the chart?', history, imageHost);
  expect(followUp.previousMessages[0].content).toEqual(turn.submitted[0].content);
});

describe('a stored file source', () => {
  /** Values as servers store them. Each has to open for as long as one may be stored. */
  const stored = {
    v1: 'v1:AQEBAQEBAQEBAQEB:IP/ZHaXnb6mfDGccVHLH9A==:aR3s1LlW/5vJeLGoJWW0wmocELecymGpju29mcZyvtTgrMb1Y/fxZPH4usQ1QNK2MyKK7tykqEcl/cwgcyXayHMzVW61oJyxTqTs04/zznUOjNPvLoTFaaYFst+QAhr2nZuZQl9/mRmCOE+//Hrz',
    v2: 'v2:AgICAgICAgICAgIC:W4AW3M3nsLj/eDjLzXIVvQ==:bqHiW2dFmGNuZ1paitqykWdrUHaaGl0yNoZXObD82TicBct9yfFsJoFEieOg1pjDv8dHUh3vnPWMIgB7GT0Bp5Xc135wtVldHrkd4fit0jpCk+t/mXLhwJI0G6tNONG/XQP7exslV2dxPBdejRMf',
  };
  const rows = (responseFileReplay: string, messageId = 'message') => [
    {
      messageId,
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '[File: inline.txt]' }],
      responseFileReplay,
    },
  ];

  it.each(['v1', 'v2'] as const)('opens in %s at its place only', async (version) => {
    const { previousMessages } = await run('again', rows(stored[version]));
    const { turn } = await saved([{ role: 'user', content: [inline] }]);
    expect(previousMessages[0].content).toEqual(turn.submitted[0].content);
    await expect(run('again', rows(stored[version], 'other'))).rejects.toMatchObject({
      status: 409,
    });
  });

  it("opens in v2 with the key of the row's owner only", async () => {
    const other = () => createTestText('responses', { own: Buffer.alloc(32, 0x11) });
    for (const getOwnerText of [
      () => createKeylessText(),
      other,
      () => createTestText('schedules'),
    ])
      await expect(run('again', rows(stored.v2), { ...host, getOwnerText })).rejects.toMatchObject({
        status: 409,
      });
  });

  it('is not given up where the key cannot be read now', async () => {
    const away = {
      ...createKeylessText(),
      unlock: () => Promise.reject(new Error('database away')),
    };
    await expect(
      run('again', rows(stored.v2), { ...host, getOwnerText: () => away }),
    ).rejects.toThrow('database away');
  });

  it('is written as v2', async () => {
    const { rows: written } = await saved([{ role: 'user', content: [inline] }]);
    expect(written[0].responseFileReplay).toMatch(/^v2:/);
  });

  it('is not stored where the key cannot be had, and needs none where nothing is stored', async () => {
    const input = [{ role: 'user' as const, content: [inline] }];
    const keyless = { ...host, getOwnerText: () => createKeylessText() };
    await expect(run(input, [], keyless)).rejects.toMatchObject({ status: 503 });
    const getOwnerText = jest.fn(host.getOwnerText);
    await run(input, [], { ...host, getOwnerText }, false);
    await run('no files', [], { ...host, getOwnerText });
    expect(getOwnerText).not.toHaveBeenCalled();
  });
});
