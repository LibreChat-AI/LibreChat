import { ContentTypes, FileSources } from 'librechat-data-provider';
import {
  getAzureResponseEndpoint,
  isPrivateAzureResponse,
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

test.each([
  [
    {
      AZURE_STORAGE_PUBLIC_ACCESS: 'false',
      AZURE_STORAGE_CONNECTION_STRING: 'AccountName=account;SharedAccessSignature=sv=1&sig=x',
    },
    true,
  ],
  [
    {
      AZURE_STORAGE_PUBLIC_ACCESS: 'true',
      AZURE_STORAGE_CONNECTION_STRING: 'AccountName=account;SharedAccessSignature=sv=1&sig=x',
    },
    false,
  ],
  [
    {
      AZURE_STORAGE_PUBLIC_ACCESS: 'false',
      AZURE_STORAGE_CONNECTION_STRING: 'AccountName=account;AccountKey=key',
    },
    false,
  ],
  [{ AZURE_STORAGE_PUBLIC_ACCESS: 'false' }, false],
] as const)('detects private Azure mode from configuration only: %p', (env, expected) => {
  expect(isPrivateAzureResponse(env)).toBe(expected);
});

test('maps private Azure responses without changing stored files or unrelated URLs', () => {
  const file = { file_id: 'file 1', source: FileSources.azure_blob, filepath: signed };
  const other = { file_id: 'other', source: FileSources.s3, filepath: signed };
  expect(sanitizeAzureFile(file, base, true).filepath).toBe(
    '/api/files/azure-private/file/file%201',
  );
  expect(sanitizeAzureFile(other, base, true)).toBe(other);
  expect(
    sanitizeAzureFile({ source: FileSources.azure_blob, filepath: signed }, base, true).filepath,
  ).toBe(signed);
  expect(sanitizeAzureFile({ filepath: signed, file_id: 'embedded' }, base, true).filepath).toBe(
    '/api/files/azure-private/file/embedded',
  );
  expect(
    sanitizeAzureUser({ _id: { toString: () => 'user 1' }, avatar: signed }, base, true).avatar,
  ).toBe('/api/files/azure-private/user/user%201/avatar');
  expect(sanitizeAzureAvatar({ id: 'user 2', avatar: signed }, base, true).avatar).toBe(
    '/api/files/azure-private/user/user%202/avatar',
  );
  const agent = { id: 'agent 1', avatar: { source: FileSources.azure_blob, filepath: signed } };
  expect(sanitizeAzureAgent(agent, { endpoint: base, privateAzure: true }).avatar?.filepath).toBe(
    '/api/files/azure-private/agent/agent%201/avatar',
  );
  expect(
    sanitizeAzureMessages(
      [
        {
          files: [file, other],
          attachments: [{ filepath: signed, conversationId: 'c', messageId: 'm', toolCallId: 't' }],
        },
      ],
      base,
      true,
    )[0],
  ).toEqual({
    files: [{ ...file, filepath: '/api/files/azure-private/file/file%201' }, other],
    attachments: [{ filepath: signed, conversationId: 'c', messageId: 'm', toolCallId: 't' }],
  });
  expect(file.filepath).toBe(signed);
  expect(agent.avatar.filepath).toBe(signed);
});
