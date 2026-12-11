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
