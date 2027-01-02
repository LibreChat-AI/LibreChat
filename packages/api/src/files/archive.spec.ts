import OpenAI from 'openai';
import { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { getStorage } from 'firebase/storage';
import { initializeApp, deleteApp } from 'firebase/app';
import { FileContext, FileSources, cloudfrontConfigSchema } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ClientOptions } from 'openai';
import {
  getArchiveFileKeys,
  createArchiveFileHandlers,
  createArchiveDownloadHandler,
} from './archive';
import { parseS3Key } from '~/storage/s3/crud';

const config = {
  paths: { publicPath: '/fixture/public', imageOutput: '/fixture/public/images' },
  fileStrategies: { image: FileSources.local, document: FileSources.s3 },
} as AppConfig;
const req = { user: { id: 'owner' }, config };
const name = '12345678-1234-4321-8123-123456789abc__copy.webp';
const key = `images/owner/${name}`;
const primary = {
  user: 'owner',
  source: FileSources.openai,
  file_id: 'file-archive',
  filepath: 'https://api.openai.com/v1/files/owner/file-archive/result.txt',
};
const image = {
  ...primary,
  type: 'image/png',
  context: FileContext.assistants,
  filepath: `/${key}`,
};
const aws = { AWS_REGION: 'us-east-2', AWS_BUCKET_NAME: 'archive-bucket' };
const env = {
  ASSISTANTS_API_KEY: 'archive-key',
  AZURE_STORAGE_ACCOUNT_NAME: 'account',
  ...aws,
};
const s3URL = `https://archive-bucket.s3.us-east-2.amazonaws.com/${key}?X-Amz-Signature=old`;
const cdnKey = `i/r/us-east-2/t/tenant/${key}`;
const cdnURL = `https://cdn.example.test/origin/${cdnKey}`;
const firebaseURL = `https://firebasestorage.googleapis.com/v0/b/archive.firebasestorage.app/o/${encodeURIComponent(key)}`;
const blobURL = `http://127.0.0.1:10000/account/container/${key}`;
const firebase = initializeApp({ storageBucket: 'archive.firebasestorage.app' }, 'archive-fixture');
afterAll(() => deleteApp(firebase));

function setup(storageEnv: NodeJS.ProcessEnv = env) {
  const stream = Readable.from(['archive']);
  const files = {
    content: jest.fn().mockResolvedValue({ body: stream }),
    delete: jest.fn().mockResolvedValue({ deleted: true }),
  };
  const adapter = () => ({
    getDownloadStream: jest.fn().mockResolvedValue(stream),
    deleteFile: jest.fn().mockResolvedValue(undefined),
  });
  const deps = {
    env: storageEnv,
    parseS3Key,
    getUserKeyValues: jest.fn(),
    createClient: jest.fn().mockReturnValue({ files }),
    initializeCloudFront: jest.fn().mockReturnValue(true),
    getCloudFrontConfig: jest.fn().mockReturnValue({
      domain: 'https://cdn.example.test/origin/',
      storageRegion: 'us-east-2',
      includeRegionInPath: true,
    }),
    getFirebaseStorage: jest.fn().mockReturnValue(getStorage(firebase)),
    getAzureContainerClient: jest.fn().mockResolvedValue({
      url: 'http://127.0.0.1:10000/account/container?sig=private',
      containerName: 'container',
    }),
    adapters: {
      [FileSources.local]: adapter(),
      [FileSources.s3]: adapter(),
      [FileSources.cloudfront]: adapter(),
      [FileSources.firebase]: adapter(),
      [FileSources.azure_blob]: adapter(),
    },
  };
  return { ...createArchiveFileHandlers(deps), deps, files, stream };
}

it('uses the original Files connection rather than image storage for a provider image URL', async () => {
  const { getOpenAIFileStream, deps, files, stream } = setup();
  const file = { ...image, filepath: 'https://api.openai.com/v1/files/file-archive' };
  await expect(getOpenAIFileStream(req, file)).resolves.toBe(stream);
  expect(deps.createClient).toHaveBeenCalledWith({
    apiKey: 'archive-key',
    baseURL: 'https://api.openai.com/v1',
  });
  expect(files.content).toHaveBeenCalledWith(file.file_id);
  expect(deps.adapters.local.getDownloadStream).not.toHaveBeenCalled();
  expect(deps.getUserKeyValues).not.toHaveBeenCalled();
});

it.each(['file-archive', 'owner/file-archive', 'owner/file-archive/result.txt'])(
  'reads and deletes a historical slash-terminated Files path: %s',
  async (suffix) => {
    const { getOpenAIFileStream, deleteOpenAIFile, files, stream } = setup();
    const file = { ...primary, filepath: `https://api.openai.com/v1//files/${suffix}` };
    await expect(getOpenAIFileStream(req, file)).resolves.toBe(stream);
    await expect(deleteOpenAIFile(req, file)).resolves.toBeUndefined();
    expect(files.content).toHaveBeenCalledWith(primary.file_id);
    expect(files.delete).toHaveBeenCalledWith(primary.file_id);
  },
);

it('does not accept a different owner or file at a historical Files path', async () => {
  const { getOpenAIFileStream, deleteOpenAIFile, deps } = setup();
  const file = { ...primary, filepath: 'https://api.openai.com/v1//files/other/file-archive' };
  await expect(getOpenAIFileStream(req, file)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  await expect(
    deleteOpenAIFile(req, {
      ...file,
      filepath: file.filepath.replace('other/file-archive', 'owner/file-other'),
    }),
  ).rejects.toThrow('Archived file storage is unavailable');
  expect(deps.createClient).not.toHaveBeenCalled();
});

it('reads only the owner’s active archive credentials', async () => {
  const { getOpenAIFileStream, deps } = setup({ ASSISTANTS_API_KEY: 'user_provided' });
  deps.getUserKeyValues.mockResolvedValue({ apiKey: 'user-key' });
  await expect(getOpenAIFileStream({ user: { id: 'viewer' } }, primary)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.getUserKeyValues).not.toHaveBeenCalled();
  await getOpenAIFileStream(req, primary);
  expect(deps.getUserKeyValues).toHaveBeenCalledWith({
    userId: 'owner',
    name: 'assistants',
    activeOnly: true,
  });
  expect(deps.createClient).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'user-key' }));
});

it('describes archive credential slots without exposing the configured URLs', () => {
  const env = {
    ASSISTANTS_API_KEY: 'user_provided',
    AZURE_ASSISTANTS_API_KEY: 'user_provided',
    AZURE_ASSISTANTS_BASE_URL: 'https://archive.example.test/openai',
  };
  expect(getArchiveFileKeys(env)).toEqual([
    { name: 'assistants', userProvideURL: false },
    { name: 'azureAssistants', userProvideURL: false },
  ]);
  expect(getArchiveFileKeys({ ...env, AZURE_ASSISTANTS_BASE_URL: 'user_provided' })).toEqual([
    { name: 'assistants', userProvideURL: false },
    { name: 'azureAssistants', userProvideURL: true },
  ]);
  expect(getArchiveFileKeys({ AZURE_ASSISTANTS_API_KEY: 'user_provided' })).toBeUndefined();
  expect(getArchiveFileKeys({ ASSISTANTS_API_KEY: 'server-key' })).toBeUndefined();
});

it.each([
  {
    name: 'assistants',
    env: { ASSISTANTS_API_KEY: 'user_provided' },
    file: primary,
    baseURL: 'https://api.openai.com/v1',
  },
  {
    name: 'azureAssistants',
    env: {
      AZURE_ASSISTANTS_API_KEY: 'user_provided',
      AZURE_ASSISTANTS_BASE_URL: 'https://archive.example.test/openai',
    },
    file: {
      ...primary,
      source: FileSources.azure,
      filepath: 'https://archive.example.test/openai/files/file-archive',
    },
    baseURL: 'https://archive.example.test/openai',
  },
])('retries reads and deletes with the renewed $name key', async ({ name, env, file, baseURL }) => {
  const { getOpenAIFileStream, deleteOpenAIFile, deps, files, stream } = setup(env);
  deps.getUserKeyValues.mockRejectedValueOnce(new Error('Expired key'));
  await expect(getOpenAIFileStream(req, file)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.createClient).not.toHaveBeenCalled();

  deps.getUserKeyValues.mockResolvedValue({ apiKey: 'renewed-key' });
  await expect(getOpenAIFileStream(req, file)).resolves.toBe(stream);
  await expect(deleteOpenAIFile(req, file)).resolves.toBeUndefined();
  expect(deps.getUserKeyValues.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [{ name, userId: 'owner', activeOnly: true }]),
  );
  expect(deps.createClient.mock.calls).toEqual([
    [{ apiKey: 'renewed-key', baseURL }],
    [{ apiKey: 'renewed-key', baseURL }],
  ]);
  expect(files.delete).toHaveBeenCalledWith(file.file_id);
});

it('does not follow a mismatched Files URL or fall back to ordinary chat credentials', async () => {
  await expect(
    setup().getOpenAIFileStream(req, {
      ...primary,
      filepath: 'https://wrong.example/v1/files/file-archive',
    }),
  ).rejects.toThrow('Archived file storage is unavailable');
  await expect(
    setup({ OPENAI_API_KEY: 'chat-key' }).getOpenAIFileStream(req, primary),
  ).rejects.toThrow('Archived file storage is unavailable');
});

it.each([
  [FileSources.local, image.filepath, image.filepath],
  [FileSources.s3, s3URL, key],
  [FileSources.cloudfront, cdnURL, cdnKey],
  [
    FileSources.firebase,
    `${firebaseURL}?alt=media&token=fixture&ignored=value`,
    `${firebaseURL}?alt=media&token=fixture`,
  ],
  [FileSources.azure_blob, `${blobURL}?sig=old`, blobURL],
] as const)(
  'reads and deletes a historical %s copy regardless of the upload strategy',
  async (source, filepath, target) => {
    const { deleteOpenAIFile, getOpenAIFileStream, deps, files, stream } = setup();

    const tenant = source === FileSources.cloudfront ? 'tenant' : undefined;
    const request = { ...req, user: { ...req.user, tenantId: tenant } };
    const file = {
      ...image,
      filepath,
      tenantId: tenant,
      ...(tenant ? { storageKey: cdnKey, storageRegion: 'us-east-2' } : {}),
    };
    const adapter = deps.adapters[source];
    await expect(getOpenAIFileStream(request, file)).resolves.toBe(stream);
    expect(adapter.getDownloadStream).toHaveBeenCalledWith(request, target);
    expect(deps.createClient).not.toHaveBeenCalled();

    await deleteOpenAIFile(request, file);
    expect(adapter.deleteFile).toHaveBeenCalledWith(
      request,
      expect.objectContaining({
        source,
        ...(source === FileSources.s3 || source === FileSources.cloudfront
          ? { storageKey: target }
          : { filepath: target }),
      }),
    );
    expect(files.delete).toHaveBeenCalledWith(file.file_id);
    expect(adapter.deleteFile.mock.invocationCallOrder[0]).toBeLessThan(
      files.delete.mock.invocationCallOrder[0],
    );
  },
);

it('reads and deletes a historical local image when imageOutput is outside publicPath', async () => {
  const { deleteOpenAIFile, getOpenAIFileStream, deps, stream } = setup();
  const request = {
    ...req,
    config: { ...config, paths: { ...config.paths, imageOutput: '/fixture/served' } },
  } as typeof req;
  const adapter = deps.adapters[FileSources.local];

  await expect(getOpenAIFileStream(request, image)).resolves.toBe(stream);
  expect(adapter.getDownloadStream).toHaveBeenCalledWith(request, image.filepath);

  await deleteOpenAIFile(request, image);
  expect(adapter.deleteFile).toHaveBeenCalledWith(
    request,
    expect.objectContaining({ source: FileSources.local, filepath: image.filepath }),
  );
});

it('initializes configured CloudFront only for a validated archive copy', async () => {
  const { getOpenAIFileStream, deps, stream } = setup();
  deps.getCloudFrontConfig.mockReturnValue(null);
  const cloudfront = cloudfrontConfigSchema.parse({
    domain: 'https://cdn.example.test/origin/',
    storageRegion: 'us-east-2',
    includeRegionInPath: true,
  });
  const request = { config: { ...config, cloudfront }, user: { ...req.user, tenantId: 'tenant' } };
  const file = { ...image, tenantId: 'tenant', storageKey: cdnKey, filepath: cdnURL };
  await expect(getOpenAIFileStream(request, { ...file, storageKey: key })).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.initializeCloudFront).not.toHaveBeenCalled();
  await expect(getOpenAIFileStream(request, file)).resolves.toBe(stream);
  expect(deps.initializeCloudFront).toHaveBeenCalledWith(cloudfront);
  expect(deps.adapters.cloudfront.getDownloadStream).toHaveBeenCalledWith(request, cdnKey);
});

it('refuses a copy when its retained CloudFront configuration cannot initialize', async () => {
  const { deleteOpenAIFile, deps } = setup();
  deps.getCloudFrontConfig.mockReturnValue(null);
  deps.initializeCloudFront.mockReturnValue(false);
  const cloudfront = cloudfrontConfigSchema.parse({ domain: 'https://cdn.example.test/origin/' });
  const request = { config: { ...config, cloudfront }, user: { ...req.user, tenantId: 'tenant' } };
  const file = { ...image, tenantId: 'tenant', storageKey: cdnKey, filepath: cdnURL };
  await expect(deleteOpenAIFile(request, file)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.initializeCloudFront).toHaveBeenCalledWith(cloudfront);
  expect(deps.adapters.cloudfront.deleteFile).not.toHaveBeenCalled();
  expect(deps.createClient).not.toHaveBeenCalled();
});

it('accepts the configured path-style S3 endpoint for Azure Assistants uploads', async () => {
  const { getOpenAIFileStream, deleteOpenAIFile, deps } = setup({
    ...aws,
    AWS_ENDPOINT_URL: 'http://s3.example.test:9000/minio/',
    AWS_FORCE_PATH_STYLE: 'true',
    AZURE_ASSISTANTS_API_KEY: 'archive-key',
    AZURE_ASSISTANTS_BASE_URL: 'https://openai.example.test/openai',
  });

  const file = {
    ...image,
    source: FileSources.azure,
    storageKey: key,
    filepath: `http://s3.example.test:9000/minio/archive-bucket/${key}`,
  };
  await getOpenAIFileStream(req, file);
  expect(deps.adapters.s3.getDownloadStream).toHaveBeenCalledWith(req, key);
  await deleteOpenAIFile(req, file);
  expect(deps.createClient).toHaveBeenCalledWith({
    apiKey: 'archive-key',
    baseURL: 'https://openai.example.test/openai',
  });
});

it.each([
  [FileSources.local, { filepath: '/images/owner/%2e%2e%2fsecret.png' }],
  [FileSources.local, { filepath: `/${key.replace('owner', '%6fwner')}` }],
  [FileSources.local, { context: FileContext.message_attachment }],
  [FileSources.s3, { filepath: s3URL.replace('archive-bucket', 'other-bucket'), storageKey: key }],
  [FileSources.s3, { filepath: s3URL.replace('owner', 'someone'), storageKey: key }],
  [FileSources.s3, { filepath: s3URL, storageKey: `${key}.other` }],
  [FileSources.s3, { filepath: s3URL, tenantId: 'other' }],
  [FileSources.cloudfront, { filepath: cdnURL, storageKey: cdnKey, storageRegion: 'us-west-2' }],
  [FileSources.cloudfront, { filepath: cdnURL.replace('/origin/', '/another-origin/') }],
  [
    FileSources.firebase,
    { filepath: firebaseURL.replace('archive.firebasestorage.app', 'other-bucket') },
  ],
  [
    FileSources.firebase,
    { filepath: firebaseURL.replace('firebasestorage.googleapis.com', 'untrusted.example.test') },
  ],
  [FileSources.azure_blob, { filepath: blobURL.replace('/container/', '/other-container/') }],
  [FileSources.azure_blob, { filepath: blobURL.replace('/account/', '/other-account/') }],
  [
    FileSources.azure_blob,
    { filepath: blobURL.replace('127.0.0.1:10000', 'untrusted.example.test') },
  ],
] as const)('rejects a mismatched %s archive record before dispatch', async (source, override) => {
  const { getOpenAIFileStream, deleteOpenAIFile, deps } = setup();

  const request = { ...req, user: { ...req.user, tenantId: 'tenant' } };
  const file = {
    ...image,
    ...(source === FileSources.cloudfront ? { tenantId: 'tenant' } : {}),
    ...override,
  };
  await expect(getOpenAIFileStream(request, file)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  await expect(deleteOpenAIFile(request, file)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.createClient).not.toHaveBeenCalled();
  expect(deps.adapters[source].getDownloadStream).not.toHaveBeenCalled();
  expect(deps.adapters[source].deleteFile).not.toHaveBeenCalled();
});

it.each([
  ['from another region', 'us-west-2', cdnKey.replace('us-east-2', 'us-west-2')],
  ['from before regional keys were enabled', undefined, cdnKey.replace('r/us-east-2/', '')],
] as const)(
  'reads a CloudFront copy %s without an unverified deletion',
  async (_, storageRegion, storageKey) => {
    const { getOpenAIFileStream, deleteOpenAIFile, deps, stream, files } = setup();

    const request = { ...req, user: { ...req.user, tenantId: 'tenant' } };
    const file = {
      ...image,
      filepath: cdnURL.replace(cdnKey, storageKey),
      tenantId: 'tenant',
      storageRegion,
      storageKey,
    };
    await expect(getOpenAIFileStream(request, file)).resolves.toBe(stream);
    expect(deps.adapters.cloudfront.getDownloadStream).toHaveBeenCalledWith(request, storageKey);
    await expect(deleteOpenAIFile(request, file)).rejects.toThrow(
      'Archived file storage is unavailable',
    );
    expect(deps.adapters.cloudfront.deleteFile).not.toHaveBeenCalled();
    expect(files.delete).not.toHaveBeenCalled();
  },
);

it('permits a copy-only download but never deletes the copy without trusted Files credentials', async () => {
  const { getOpenAIFileStream, deleteOpenAIFile, deps, stream } = setup({
    ASSISTANTS_API_KEY: 'user_provided',
    ASSISTANTS_BASE_URL: 'user_provided',
  });
  deps.getUserKeyValues.mockResolvedValue({
    apiKey: 'user-key',
    baseURL: 'https://example.test/v1',
  });
  await expect(getOpenAIFileStream(req, image)).resolves.toBe(stream);
  expect(deps.getUserKeyValues).not.toHaveBeenCalled();
  await expect(deleteOpenAIFile(req, image)).rejects.toThrow(
    'Archived file storage is unavailable',
  );
  expect(deps.adapters.local.deleteFile).not.toHaveBeenCalled();
  expect(deps.createClient).not.toHaveBeenCalled();
});

it('uses only the key and address saved in the settings of a user', async () => {
  const OPENAI_CUSTOM_HEADERS = 'X-Server: server-header\nAuthorization: Bearer server-openai';
  jest.replaceProperty(process, 'env', {
    ...process.env,
    OPENAI_PROJECT_ID: 'server-project',
    OPENAI_ORGANIZATION: 'server-organization',
    OPENAI_CUSTOM_HEADERS,
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
  const { getOpenAIFileStream, deps } = setup({
    ASSISTANTS_API_KEY: 'user_provided',
    ASSISTANTS_BASE_URL: 'user_provided',
    OPENAI_CUSTOM_HEADERS,
  });
  const baseURL = 'https://203.0.113.7/v1';
  deps.getUserKeyValues.mockResolvedValue({ apiKey: 'user-key', baseURL });
  deps.createClient.mockImplementation(
    (connection: ClientOptions) =>
      new OpenAI({ organization: process.env.OPENAI_ORGANIZATION, ...connection }),
  );
  await getOpenAIFileStream(req, {
    ...primary,
    filepath: `${baseURL}/files/owner/file-archive/result.txt`,
  });
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  jest.restoreAllMocks();
  expect(JSON.stringify([...headers])).not.toContain('server-');
  expect(headers.get('authorization')).toBe('Bearer user-key');
});

it('does not report the whole file missing when an unconfirmed copy delete fails', async () => {
  const { deleteOpenAIFile, deps, files } = setup();

  const error = Object.assign(new Error('Bucket not found'), { status: 404 });
  deps.adapters.s3.deleteFile.mockRejectedValue(error);
  await expect(deleteOpenAIFile(req, { ...image, filepath: s3URL })).rejects.toMatchObject({
    message: 'Archived image deletion failed',
    cause: error,
  });
  expect(files.delete).not.toHaveBeenCalled();
});

it('keeps the process up when the client leaves and the archived copy is gone', async () => {
  const stream = createReadStream('/nonexistent/librechat-missing.bin');
  const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
  const download = createArchiveDownloadHandler({
    getStream: async () => stream,
    getMetadata: () => ({}),
    getContentDisposition: (filename) => filename,
    logger: { error: jest.fn() },
  });
  const request = { fileAccess: { file: { ...primary, filename: 'result.txt' } } };

  await download(request as never, { destroyed: true } as never, jest.fn());

  await expect(closed).resolves.toBeUndefined();
});
