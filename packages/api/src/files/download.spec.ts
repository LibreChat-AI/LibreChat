import { FileSources } from 'librechat-data-provider';
import type { Request } from 'express';
import { createFileDownload, getDownloadFileMetadata } from './download';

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

describe('createFileDownload', () => {
  const file = {
    file_id: 'file-1',
    filename: 'chart.png',
    filepath: '/uploads/chart.png',
    source: FileSources.s3,
    type: 'image/webp',
  };
  const req = {} as Request;
  const create = (getDownloadURL?: jest.Mock) =>
    createFileDownload({
      cleanFileName: (name) => name,
      getStrategyFunctions: () => ({ getDownloadURL }),
      getContentDisposition: (name) => name,
    });

  it('names a direct link after the format the image is stored in', async () => {
    const sign = jest.fn().mockResolvedValue('https://storage.example.com/chart');

    await expect(create(sign).getDirect(req, file)).resolves.toEqual({
      url: 'https://storage.example.com/chart',
      filename: 'chart.webp',
    });
    expect(sign).toHaveBeenCalledWith({
      req,
      file,
      customFilename: 'chart.webp',
      contentType: 'image/webp',
    });
  });

  it('answers null where the storage cannot make a link', async () => {
    await expect(create().getDirect(req, file)).resolves.toBeNull();
    await expect(
      create(jest.fn().mockResolvedValue(null)).getDirect(req, file),
    ).resolves.toBeNull();
  });
});
