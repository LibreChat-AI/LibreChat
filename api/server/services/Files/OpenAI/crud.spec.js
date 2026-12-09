const { FileContext, FileSources } = require('librechat-data-provider');
const mockRemoteDelete = jest.fn();
const mockLocalDelete = jest.fn();
jest.mock('openai', () => jest.fn(() => ({ files: { delete: mockRemoteDelete } })));
jest.mock('~/models', () => ({ getUserKeyValues: jest.fn() }));
jest.mock('~/server/services/Files/Local/crud', () => ({ deleteLocalFile: mockLocalDelete }));
const { deleteOpenAIFile } = require('./crud');

const req = {
  user: { id: 'owner' },
  config: { paths: { publicPath: '/fixture/public', imageOutput: '/fixture/public/images' } },
};
const file = {
  user: 'owner',
  source: FileSources.openai,
  context: FileContext.assistants,
  file_id: 'file-archive',
  type: 'image/png',
  filepath: '/images/owner/12345678-1234-4321-8123-123456789abc__copy.png',
};

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    ASSISTANTS_API_KEY: 'fixture-key',
    ASSISTANTS_BASE_URL: '',
  });
  mockRemoteDelete.mockReset().mockResolvedValue({ deleted: true });
  mockLocalDelete.mockReset().mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

it('deletes both copies through the public archive helpers before reporting success', async () => {
  const onDelete = jest.fn();
  await deleteOpenAIFile(req, file, undefined, onDelete);
  expect(mockLocalDelete).toHaveBeenCalledWith(req, { ...file, source: FileSources.local });
  expect(mockRemoteDelete).toHaveBeenCalledWith(file.file_id);
  expect(onDelete.mock.invocationCallOrder[0]).toBeLessThan(
    mockLocalDelete.mock.invocationCallOrder[0],
  );
  expect(mockLocalDelete.mock.invocationCallOrder[0]).toBeLessThan(
    mockRemoteDelete.mock.invocationCallOrder[0],
  );
});

it('keeps the deletion pending if the provider copy cannot be confirmed', async () => {
  mockRemoteDelete.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
  await expect(deleteOpenAIFile(req, file)).rejects.toThrow('Archived file storage is unavailable');
});
