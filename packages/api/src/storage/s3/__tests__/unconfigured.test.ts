import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { ServerRequest } from '~/types';
import { uploadFileToS3 } from '../crud';

describe('uploadFileToS3 without S3 settings', () => {
  const region = process.env.AWS_REGION;

  beforeAll(() => {
    delete process.env.AWS_REGION;
  });

  afterAll(() => {
    if (region != null) {
      process.env.AWS_REGION = region;
    }
  });

  it('rejects and removes the temp file without leaving a stream to fail on it', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 's3-upload-'));
    const staged = path.join(root, 'data.csv');
    await fs.promises.writeFile(staged, 'a,b\n1,2\n');
    try {
      await expect(
        uploadFileToS3({
          req: { user: { id: 'user' } } as ServerRequest,
          file: { path: staged, originalname: 'data.csv' } as Express.Multer.File,
          file_id: 'file',
        }),
      ).rejects.toThrow('S3 not initialized');
      /* A leaked stream reports its failed open on a later turn, which fails this test. */
      await fs.promises.stat(root);
      await setImmediate();
      expect(fs.existsSync(staged)).toBe(false);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
