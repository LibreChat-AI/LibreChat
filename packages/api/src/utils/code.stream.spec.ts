import os from 'node:os';
import path from 'node:path';
import fs, { createReadStream } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { createCodeApiUploadRegistry, withCodeApiUploadRecovery } from './code';
import { createLocalFileDeleter } from '~/storage/local';

describe('withCodeApiUploadRecovery with a stored file', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'code-upload-'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('reports the upload failure when the stored file is deleted before its stream opens', async () => {
    const uploads = path.join(root, 'uploads');
    const stored = path.join(uploads, 'user', 'data.csv');
    await fs.promises.mkdir(path.dirname(stored), { recursive: true });
    await fs.promises.writeFile(stored, 'a,b\n1,2\n');
    const deleteStored = createLocalFileDeleter({
      deleteRagFile: async () => true,
      logger: { warn: jest.fn(), error: jest.fn() },
    });
    let source: ReadStream | undefined;
    let closed: Promise<unknown> | undefined;

    const upload = withCodeApiUploadRecovery({
      registry: createCodeApiUploadRegistry(),
      scope: 'route:user',
      label: 'uploading',
      openSource: async () => {
        source = createReadStream(stored);
        closed = new Promise((resolve) => source?.once('close', () => resolve(undefined)));
        return source;
      },
      upload: async () => {
        throw new Error('Code Interpreter is not configured');
      },
    }).catch(async (error: unknown) => {
      await deleteStored(
        { user: { id: 'user' }, config: { paths: { publicPath: root, uploads } } },
        { file_id: 'file', filepath: '/uploads/user/data.csv' },
      );
      throw error;
    });

    await expect(upload).rejects.toThrow('Code Interpreter is not configured');
    await closed;
    expect(source?.destroyed).toBe(true);
    expect(fs.existsSync(stored)).toBe(false);
  });
});
