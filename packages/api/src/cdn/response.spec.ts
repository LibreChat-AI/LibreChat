import { ContentTypes, FileSources } from 'librechat-data-provider';
import {
  getAzureResponseEndpoint,
  sanitizeAzureAgent,
  sanitizeAzureAvatar,
  sanitizeAzureFile,
  sanitizeAzureMessages,
  sanitizeAzureUser,
} from './response';

const base = 'https://account.blob.core.windows.net/files';
const signed = `${base}/images/owner/avatar.png?sv=1&sig=placeholder&manual=true`;

test('keeps only the manual flag for an avatar at the configured container', () => {
  const endpoint = getAzureResponseEndpoint({
    AZURE_STORAGE_CONNECTION_STRING:
      'DefaultEndpointsProtocol=https;AccountName=account;SharedAccessSignature=sv=1&sig=placeholder',
  });
  expect(sanitizeAzureAvatar({ avatar: signed }, endpoint)).toEqual({
    avatar: `${base}/images/owner/avatar.png?manual=true`,
  });
  expect(sanitizeAzureUser({ id: 'owner', avatar: signed }, endpoint)).toEqual({
    id: 'owner',
    avatar: `${base}/images/owner/avatar.png?manual=true`,
  });
  expect(
    sanitizeAzureAvatar({ avatar: 'https://other.example/a?sig=placeholder' }, endpoint),
  ).toEqual({
    avatar: 'https://other.example/a?sig=placeholder',
  });
});

test('cleans only Azure-sourced files, agents and message attachments', () => {
  const file = { source: FileSources.azure_blob, filepath: signed };
  expect(sanitizeAzureFile(file).filepath).toBe(`${base}/images/owner/avatar.png`);
  expect(sanitizeAzureFile({ ...file, source: FileSources.s3 })).toEqual({
    ...file,
    source: FileSources.s3,
  });
  expect(sanitizeAzureAgent({ avatar: file }).avatar?.filepath).toBe(
    `${base}/images/owner/avatar.png?manual=true`,
  );
  expect(
    sanitizeAzureMessages(
      [
        {
          content: [{ type: ContentTypes.STEER, steer: 'use this', files: [{ filepath: signed }] }],
        },
      ],
      base,
    )[0].content?.[0],
  ).toMatchObject({ files: [{ filepath: `${base}/images/owner/avatar.png` }] });
  expect(sanitizeAzureMessages([{ content: [null, 'text', 0] }] as never)[0].content).toEqual([
    null,
    'text',
    0,
  ]);
  const sourceLess = { filepath: signed };
  const attachment = {
    ...sourceLess,
    filename: 'avatar.png',
    conversationId: 'conversation',
    expiresAt: 0,
    messageId: 'message',
    toolCallId: 'tool',
  };
  expect(
    sanitizeAzureMessages([{ files: [sourceLess], attachments: [attachment] }], base)[0],
  ).toEqual({
    files: [{ filepath: `${base}/images/owner/avatar.png` }],
    attachments: [{ ...attachment, filepath: `${base}/images/owner/avatar.png` }],
  });
  expect(sanitizeAzureMessages([{ files: [sourceLess], attachments: [attachment] }])[0]).toEqual({
    files: [sourceLess],
    attachments: [attachment],
  });
  expect(sanitizeAzureMessages([{ files: [file] }])[0].files?.[0].filepath).toBe(
    `${base}/images/owner/avatar.png`,
  );
});

test('keeps null and primitive stored files and attachments without breaking Azure filtering', () => {
  const clean = `${base}/images/owner/avatar.png`;
  const entry = { source: FileSources.azure_blob, filepath: signed };
  const history = [{ files: [null, 'text', 0, entry], attachments: [null, 'text', 0, entry] }];
  const [message] = sanitizeAzureMessages(history as never);
  expect(message.files).toEqual([null, 'text', 0, { ...entry, filepath: clean }]);
  expect(message.attachments).toEqual([null, 'text', 0, { ...entry, filepath: clean }]);
  expect(history[0].files[3]).toBe(entry);
  expect(
    sanitizeAzureMessages([
      { files: [null, 'text', 0], attachments: [null, 'text', 0] },
    ] as never)[0],
  ).toEqual({
    files: [null, 'text', 0],
    attachments: [null, 'text', 0],
  });
});

describe('private SAS container responses', () => {
  const env = process.env;
  const owner = '65cfb246f7ecadb8b1e8036c';
  const blob = `${base}/images/${owner}`;
  const sas = 'BlobEndpoint=https://account.blob.core.windows.net/;SharedAccessSignature=sv=1';
  const endpoint = `${base}/`;
  const respond = () => {
    const file = { source: FileSources.azure_blob, filepath: `${blob}/f1__my%20photo.webp` };
    return {
      file: sanitizeAzureFile(file).filepath,
      upload: sanitizeAzureFile({ ...file, filepath: `${base}/uploads/${owner}/f2__doc.pdf` })
        .filepath,
      user: sanitizeAzureUser({ avatar: `${blob}/avatar-1.png?manual=true` }, endpoint).avatar,
      agent: sanitizeAzureAgent({
        avatar: { source: FileSources.azure_blob, filepath: `${blob}/agent-a-avatar-1.png` },
      }).avatar?.filepath,
      message: sanitizeAzureMessages([{ files: [file] }], endpoint)[0].files?.[0].filepath,
    };
  };

  afterEach(() => {
    process.env = env;
  });

  test('points images and avatars at the authorized app route', () => {
    process.env = {
      ...env,
      AZURE_STORAGE_CONNECTION_STRING: sas,
      AZURE_STORAGE_PUBLIC_ACCESS: 'false',
    };
    expect(respond()).toEqual({
      file: `/images/${owner}/f1__my%20photo.webp`,
      upload: `${base}/uploads/${owner}/f2__doc.pdf`,
      user: `/images/${owner}/avatar-1.png?manual=true`,
      agent: `/images/${owner}/agent-a-avatar-1.png`,
      message: `/images/${owner}/f1__my%20photo.webp`,
    });
  });

  test.each([
    ['AccountKey', 'AccountName=account;AccountKey=a2V5', 'false'],
    ['public SAS', sas, 'true'],
  ])('keeps the blob URL for a %s container', (_name, connection, access) => {
    process.env = {
      ...env,
      AZURE_STORAGE_CONNECTION_STRING: connection,
      AZURE_STORAGE_PUBLIC_ACCESS: access,
    };
    expect(respond()).toEqual({
      file: `${blob}/f1__my%20photo.webp`,
      upload: `${base}/uploads/${owner}/f2__doc.pdf`,
      user: `${blob}/avatar-1.png?manual=true`,
      agent: `${blob}/agent-a-avatar-1.png`,
      message: `${blob}/f1__my%20photo.webp`,
    });
  });
});
