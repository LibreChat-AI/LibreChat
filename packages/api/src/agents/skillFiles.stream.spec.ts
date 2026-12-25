import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { Readable } from 'node:stream';
import fs, { createReadStream } from 'node:fs';
import type { PrimeSkillFilesParams } from './skillFiles';
import { createCodeApiUploadRegistry } from '~/utils';
import { primeSkillFiles } from './skillFiles';

/** A stored file whose record outlived it, opened the way local storage opens it. */
describe('primeSkillFiles with a stored file that is gone', () => {
  let root: string;
  let closed: Promise<unknown>;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'skill-prime-'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const openGone = (): Readable => {
    const stream = createReadStream(path.join(root, 'gone.txt'));
    closed = new Promise((resolve) => stream.once('close', () => resolve(undefined)));
    return stream;
  };

  const prime = (
    open: Record<string, () => Promise<Readable>>,
    signal?: AbortSignal,
  ): { result: ReturnType<typeof primeSkillFiles>; upload: jest.Mock } => {
    const upload = jest.fn();
    const result = primeSkillFiles({
      skill: { _id: new Types.ObjectId(), name: 'notes', body: 'body', version: 1 },
      skillFiles: Object.keys(open).map((name) => ({
        relativePath: name,
        filename: name,
        filepath: name,
        source: 'local',
        bytes: 1,
      })),
      req: { user: { id: 'user-1' } } as PrimeSkillFilesParams['req'],
      uploadRegistry: createCodeApiUploadRegistry(),
      getStrategyFunctions: () => ({
        getDownloadStream: (_req: unknown, filepath: string) => open[filepath](),
      }),
      batchUploadCodeEnvFiles: upload,
      signal,
    });
    return { result, upload };
  };

  it('keeps the cancellation when the run is stopped before the file opens', async () => {
    const controller = new AbortController();

    const { result } = prime(
      {
        'gone.txt': async () => {
          const stream = openGone();
          controller.abort();
          return stream;
        },
      },
      controller.signal,
    );

    await expect(result).rejects.toThrow('aborted');
    await closed;
  });

  it('skips the skill when another file fails before this one opens', async () => {
    const { result, upload } = prime({
      'gone.txt': async () => openGone(),
      'denied.txt': async () => {
        throw new Error('storage unavailable');
      },
    });

    await expect(result).resolves.toBeNull();
    await closed;
    expect(upload).not.toHaveBeenCalled();
  });

  it('skips the skill when the file fails while another is still opening', async () => {
    const { result, upload } = prime({
      'gone.txt': async () => openGone(),
      'slow.txt': async () => {
        await closed;
        return Readable.from('slow');
      },
    });

    await expect(result).resolves.toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });
});
