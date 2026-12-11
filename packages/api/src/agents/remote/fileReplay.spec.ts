import { Readable } from 'node:stream';
import fetch, { Response } from 'node-fetch';
import type { InputItem } from '../responses/types';
import type { FileInputHost } from './documents';
import type { ServerRequest } from '~/types';
import {
  loadForegroundResponseHistory,
  saveForegroundResponseInputs,
} from '../responses/foreground';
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
const getFiles = jest.fn();
const stream = jest.fn();
const host: FileInputHost = {
  req: request,
  principal: owner,
  primaryConfig: provider,
  recipients: [provider],
  getFiles,
  getStrategyFunctions: () => ({ getDownloadStream: stream }),
};
const network = jest.mocked(fetch);
const key = process.env.CREDS_KEY;
beforeAll(() => {
  process.env.CREDS_KEY = 'ab'.repeat(32);
});
afterAll(() => {
  if (key === undefined) delete process.env.CREDS_KEY;
  else process.env.CREDS_KEY = key;
});
beforeEach(() => {
  jest.clearAllMocks();
  getFiles.mockResolvedValue([uploaded]);
  stream.mockImplementation(async () => Readable.from(['works']));
  network.mockImplementation(
    async () => new Response('remote', { headers: { 'content-type': 'text/plain' } }),
  );
});
async function run(
  input: string | InputItem[],
  history: Awaited<ReturnType<typeof loadForegroundResponseHistory>> = [],
  nextHost: FileInputHost = host,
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
async function saved(input: string | InputItem[]) {
  const turn = await run(input);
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
  expect(getMessages).toHaveBeenCalledWith(
    { conversationId: 'conversation', user: 'owner', messageId: { $in: [rows[0].messageId] } },
    'messageId expiredAt +responseFileReplay',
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
  expect(getFiles).toHaveBeenCalledTimes(2);
  expect(stream).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenCalledTimes(2);
  expect(follow.messages[0]).not.toHaveProperty('responseFileReplay');
});
it('restores document history under native file policy and checks current filters before opening storage', async () => {
  const { history, turn } = await saved([{ role: 'user', content: [fileId] }]);
  const native: FileInputHost = {
    runtime: { appConfig: request.config },
    principal: owner,
    primaryConfig: provider,
    recipients: [provider],
    getFiles,
    openFile: stream,
  };
  const restored = await run('again', history, native, false);
  expect(restored.previousMessages[0].content).toEqual(turn.submitted[0].content);
  getFiles.mockClear();
  stream.mockClear();
  const appConfig = {
    ...request.config,
    filters: { files: { pii: { uninspectable: 'block' } } },
  } as ServerRequest['config'];
  await expect(run('again', history, { ...native, runtime: { appConfig } })).rejects.toThrow();
  expect(getFiles).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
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
it.each(['owner', 'tenant', 'message', 'ciphertext'])(
  'rejects a transplanted or tampered sealed source: %s',
  async (change) => {
    const { history } = await saved([{ role: 'user', content: [fileId] }]);
    const altered = history.map((row) => ({ ...row }));
    const user = { ...owner };
    if (change === 'owner') user.userId = 'other';
    if (change === 'tenant') user.tenantId = 'other';
    if (change === 'message') altered[0].messageId = 'other';
    if (change === 'ciphertext') altered[0].responseFileReplay = 'v1:invalid';
    getFiles.mockClear();
    await expect(run('again', altered, { ...host, principal: user })).rejects.toMatchObject({
      status: 409,
    });
    expect(getFiles).not.toHaveBeenCalled();
  },
);
it.each(['deleted', 'expired'])(
  'refuses %s file references before opening storage',
  async (how) => {
    const { history } = await saved([{ role: 'user', content: [fileId] }]);
    getFiles.mockResolvedValue(how === 'deleted' ? [] : [{ ...uploaded, expiredAt: new Date(1) }]);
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
