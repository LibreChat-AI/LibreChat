import { FileSources } from 'librechat-data-provider';
import {
  getAzureResponseEndpoint,
  sanitizeAzureAgent,
  sanitizeAzureAvatar,
  sanitizeAzureFile,
  sanitizeAzureMessages,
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
  expect(sanitizeAzureMessages([{ files: [file] }])[0].files?.[0].filepath).toBe(
    `${base}/images/owner/avatar.png`,
  );
});
