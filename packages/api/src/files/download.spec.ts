import { FileSources } from 'librechat-data-provider';
import { getDownloadFileMetadata } from './download';

describe('getDownloadFileMetadata', () => {
  const { env } = process;
  afterEach(() => {
    process.env = env;
  });

  it('sends only allowed fields, with a private image link the browser can load', () => {
    process.env = {
      ...env,
      AZURE_STORAGE_CONNECTION_STRING: '',
      AZURE_STORAGE_ACCOUNT_NAME: 'account',
      AZURE_STORAGE_PUBLIC_ACCESS: 'false',
      AZURE_CONTAINER_NAME: 'files',
    };
    const path = 'images/65cfb246f7ecadb8b1e8036b/photo.png';
    const record = {
      _id: 'internal',
      user: 'owner',
      tenantId: 'tenant-a',
      text: 'extracted',
      width: undefined,
      file_id: 'file-1',
      source: FileSources.azure_blob,
      filepath: `https://account.blob.core.windows.net/files/${path}`,
    };

    const expected = { file_id: 'file-1', source: FileSources.azure_blob, filepath: `/${path}` };
    expect(getDownloadFileMetadata(record)).toStrictEqual(expected);
    expect(getDownloadFileMetadata({ toObject: () => record })).toStrictEqual(expected);
  });
});
