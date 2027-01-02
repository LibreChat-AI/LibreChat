import { Readable } from 'node:stream';
import { Providers } from '@librechat/agents';
import { FileSources } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { WebHistoryAgent, WebHistoryHost } from './webHistory';
import type { WebMessageExtras } from '../responses/foreground';
import type { InternalMessage } from '../responses/service';
import type { ServerRequest } from '~/types/http';
import { AttachmentObjectNotFoundError } from '~/files/encode/utils';
import { AgentAttachmentPolicyError } from '../attachments';
import { ATTACHMENT_ONLY_TEXT } from '~/files/context';
import { restoreWebMessages } from './webHistory';

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const audioBytes = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00audio-bytes');
const owner = { userId: 'owner', tenantId: 'tenant' };

const notes = {
  file_id: 'notes',
  filename: 'notes.txt',
  type: 'text/plain',
  source: FileSources.text,
  text: 'The code word is tangerine.',
  bytes: 27,
} as IMongoFile;
const picture = {
  file_id: 'picture',
  filename: 'grey.png',
  filepath: '/images/grey.png',
  storageKey: 'images/grey.png',
  type: 'image/png',
  source: FileSources.s3,
  height: 1,
  width: 1,
  bytes: pixel.length,
} as IMongoFile;
const pdf = {
  file_id: 'report',
  filename: 'report.pdf',
  filepath: '/files/report.pdf',
  storageKey: 'files/report.pdf',
  type: 'application/pdf',
  source: FileSources.s3,
  bytes: pdfBytes.length,
} as IMongoFile;
const audio = {
  file_id: 'clip',
  filename: 'clip.mp3',
  filepath: '/files/clip.mp3',
  storageKey: 'files/clip.mp3',
  type: 'audio/mpeg',
  source: FileSources.s3,
  bytes: audioBytes.length,
} as IMongoFile;

type Row = InternalMessage & WebMessageExtras;

const user = (content: string, extras: WebMessageExtras = {}): Row => ({
  role: 'user',
  content,
  ...extras,
});
const attach = (...files: IMongoFile[]) => ({
  files: files.map(({ file_id }) => ({ file_id })),
});

function createHost(agent: Partial<WebHistoryAgent> = {}, stored = [notes, picture]) {
  const primaryConfig: WebHistoryAgent = { provider: Providers.OPENAI, ...agent };
  const getDownloadStream = jest.fn(async () => Readable.from([pixel]));
  const getOwnedFileContents = jest.fn(async (ids: string[]) =>
    stored.filter(({ file_id }) => ids.includes(file_id)),
  );
  const host: WebHistoryHost = {
    req: { body: {}, config: {} } as ServerRequest,
    principal: owner,
    primaryConfig,
    recipients: [primaryConfig],
    getOwnedFileContents,
    getStrategyFunctions: jest.fn(() => ({ getDownloadStream })),
  };
  return { host, getDownloadStream, getOwnedFileContents };
}

it('reads nothing for a conversation without files, quotes or events', async () => {
  const { host, getOwnedFileContents } = createHost();
  const messages = [user('Hi'), { role: 'assistant' as const, content: 'Hello' }];
  const result = await restoreWebMessages(messages, host);
  expect(result.messages).toBe(messages);
  expect(getOwnedFileContents).not.toHaveBeenCalled();
});

it('sends the files of each message again, read once for their owner', async () => {
  const { host, getOwnedFileContents } = createHost();
  const messages = [
    user('What does it say?', attach(notes)),
    { role: 'assistant' as const, content: 'Tangerine' },
    user('And this?', attach(picture, notes)),
  ];
  const result = await restoreWebMessages(messages, host);
  expect(getOwnedFileContents.mock.calls).toEqual([[['notes', 'picture'], owner]]);
  expect(result.messages[0].content).toMatch(/tangerine[\s\S]*What does it say\?$/);
  expect(result.messages[1]).toBe(messages[1]);
  expect(result.messages[2].content).toEqual([
    { type: 'text', text: 'And this?' },
    expect.objectContaining({ type: 'image_url' }),
  ]);
  expect(JSON.stringify(result.messages[2])).not.toContain('tangerine');
  expect(result.files.map(({ file_id }) => file_id)).toEqual(['notes', 'picture']);
  expect(messages[0].content).toBe('What does it say?');
});

it('leaves out the files the agent does not send again, and says that there were some', async () => {
  const quiet = createHost({ resendFiles: false });
  const quoted = user('Why?', { ...attach(notes), quotes: ['Ships in May'] });
  const [message] = (await restoreWebMessages([quoted], quiet.host)).messages;
  expect(message.content).toMatch(/Ships in May[\s\S]*Why\?$/);
  expect(quiet.getOwnedFileContents).not.toHaveBeenCalled();

  const without = createHost({ excludedFiles: ['picture'] });
  const [alone] = (await restoreWebMessages([user('', attach(picture))], without.host)).messages;
  expect(alone.content).toBe(ATTACHMENT_ONLY_TEXT);
  expect(without.getOwnedFileContents).not.toHaveBeenCalled();
});

it('names the files that only tools open on the message that brought them', async () => {
  const [north, west, left] = ['north', 'west', 'left'].map(
    (name): IMongoFile => ({
      ...picture,
      type: 'text/csv',
      file_id: name,
      filename: `${name}.csv`,
      llmDeliveryPath: 'none',
    }),
  );
  const messages = [user('How much?', attach(north)), user('And this one?', attach(west, left))];
  const { host } = createHost({ excludedFiles: ['left'] }, [north, west, left]);
  const { messages: restored, files } = await restoreWebMessages(messages, host);
  expect(files).toEqual([]);
  expect(restored.map(({ content }) => content)).toEqual([
    'Files attached to this message: "north.csv"\nHow much?',
    'Files attached to this message: "west.csv"\nAnd this one?',
  ]);
});

it('counts its files together with those of API callers for the size limit of a turn', async () => {
  const limit = 1 / 1024;
  const fileConfig = { endpoints: { [Providers.OPENAI]: { fileLimit: 1, totalSizeLimit: limit } } };
  const { host, getDownloadStream } = createHost();
  host.req.config = { ...host.req.config, fileConfig } as ServerRequest['config'];
  const messages = [user('Look', attach(notes, picture))];
  const free = 1024 - notes.bytes - picture.bytes;
  const sent = (bytes: number) => [{ bytes, type: 'application/pdf' }];

  const fits = await restoreWebMessages(messages, host, sent(free));
  expect(fits.files).toHaveLength(2);
  getDownloadStream.mockClear();
  await expect(restoreWebMessages(messages, host, sent(free + 1))).rejects.toMatchObject({
    limitType: 'bytes',
    status: 413,
  });
  expect(getDownloadStream).not.toHaveBeenCalled();
});

it('names a file that is gone from storage and goes on', async () => {
  const { host, getDownloadStream } = createHost();
  getDownloadStream.mockRejectedValue(new AttachmentObjectNotFoundError('images/grey.png'));
  const [message] = (await restoreWebMessages([user('Look', attach(picture))], host)).messages;
  expect(message.content).toMatch(/grey\.png[\s\S]*Look$/);
});

it('sends no file that its owner no longer has', async () => {
  const { host } = createHost({}, []);
  const result = await restoreWebMessages([user('Look', attach(picture))], host);
  expect(result.messages[0].content).toBe('Look');
  expect(result.files).toEqual([]);
});

it.each([
  ['PDF', Providers.OPENAI, pdf, pdfBytes, 'file'],
  ['picture', Providers.OPENAI, picture, pixel, 'image_url'],
  ['audio', Providers.GOOGLE, audio, audioBytes, 'media'],
] as const)(
  'refuses stored %s when a second recipient endpoint is disabled, and keeps it when enabled',
  async (_label, primaryProvider, file, bytes, expectedBlockType) => {
    const second = { provider: Providers.ANTHROPIC };
    const makeHost = (disabled: boolean) => {
      const created = createHost({ provider: primaryProvider }, [file]);
      created.getDownloadStream.mockImplementation(async () => Readable.from([bytes]));
      created.host.recipients = [created.host.primaryConfig, second];
      created.host.req.config = {
        ...created.host.req.config,
        fileConfig: { endpoints: { [Providers.ANTHROPIC]: { disabled } } },
      } as ServerRequest['config'];
      return created;
    };

    const disabledHost = makeHost(true);
    await expect(
      restoreWebMessages([user('Check', attach(file))], disabledHost.host),
    ).rejects.toBeInstanceOf(AgentAttachmentPolicyError);
    expect(disabledHost.getDownloadStream).not.toHaveBeenCalled();

    const enabledHost = makeHost(false);
    const restored = await restoreWebMessages([user('Check', attach(file))], enabledHost.host);
    expect(restored.files.map(({ file_id }) => file_id)).toEqual([file.file_id]);
    expect(restored.messages[0].content).toEqual([
      { type: 'text', text: 'Check' },
      expect.objectContaining({ type: expectedBlockType }),
    ]);
    expect(enabledHost.getDownloadStream).toHaveBeenCalledTimes(1);
  },
);
