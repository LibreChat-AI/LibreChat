import { Readable } from 'stream';
import type { UploadedImageFile, UploadedImageSource } from './images';
import {
  UploadedImageError,
  resolveUploadedImageArgs,
  createUploadedImageSource,
  normalizeUploadedImageConfig,
} from './images';

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000IHDR'),
]);
const b64 = png.toString('base64');
const dataUri = `data:image/png;base64,${b64}`;

const schema = {
  type: 'object',
  properties: { prompt: { type: 'string' }, images: { type: 'array', items: { type: 'string' } } },
};
const config = normalizeUploadedImageConfig(true)!;
const record = (id: string, extra: Partial<UploadedImageFile> = {}): UploadedImageFile => ({
  file_id: id,
  filename: `${id}.png`,
  filepath: `/uploads/${id}.png`,
  type: 'image/png',
  height: 10,
  width: 10,
  ...extra,
});

function setup(files: UploadedImageFile[], read: UploadedImageSource['read'] = async () => b64) {
  const source: UploadedImageSource = {
    find: jest.fn(async (ids: string[]) => files.filter((f) => ids.includes(f.file_id))),
    read: jest.fn(read),
  };
  return source;
}

const request = (...ids: string[]) => ids.map((file_id) => ({ file_id, type: 'image/png' }));

describe('normalizeUploadedImageConfig', () => {
  it('is disabled unless set, and fills defaults for `true`', () => {
    expect(normalizeUploadedImageConfig(undefined)).toBeUndefined();
    expect(normalizeUploadedImageConfig(false)).toBeUndefined();
    expect(normalizeUploadedImageConfig(true)).toEqual({
      argument: 'images',
      maxImages: 5,
      maxBytes: 5 * 1024 * 1024,
    });
    expect(normalizeUploadedImageConfig({ argument: 'pictures', maxImages: 2 })).toEqual({
      argument: 'pictures',
      maxImages: 2,
      maxBytes: 5 * 1024 * 1024,
    });
  });
});

describe('resolveUploadedImageArgs', () => {
  it('injects request images as data URIs without mutating the model arguments', async () => {
    const args = { prompt: 'describe' };
    const source = setup([record('a')]);
    const result = await resolveUploadedImageArgs({
      args,
      schema,
      config,
      files: request('a'),
      userId: 'u1',
      source,
    });
    expect(result).toEqual({ prompt: 'describe', images: [dataUri] });
    expect(args).toEqual({ prompt: 'describe' });
    expect(source.find).toHaveBeenCalledWith(['a'], 'u1');
  });

  it('accepts an optional array declared as anyOf [array, null]', async () => {
    const optional = {
      properties: {
        images: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
      },
    };
    const result = await resolveUploadedImageArgs({
      args: {},
      schema: optional,
      config,
      files: request('a'),
      userId: 'u1',
      source: setup([record('a')]),
    });
    expect(result).toEqual({ images: [dataUri] });
  });

  it('fills a single string parameter with the first image', async () => {
    const result = await resolveUploadedImageArgs({
      args: {},
      schema: { properties: { images: { type: 'string' } } },
      config,
      files: request('a', 'b'),
      userId: 'u1',
      source: setup([record('a'), record('b')]),
    });
    expect(result).toEqual({ images: dataUri });
  });

  it('honours a configured argument name', async () => {
    const result = await resolveUploadedImageArgs({
      args: {},
      schema: { properties: { pictures: { type: 'array', items: { type: 'string' } } } },
      config: normalizeUploadedImageConfig({ argument: 'pictures' })!,
      files: request('a'),
      userId: 'u1',
      source: setup([record('a')]),
    });
    expect(result).toEqual({ pictures: [dataUri] });
  });

  it('replaces placeholders the model wrote but keeps data and http(s) URLs', async () => {
    const replaced = await resolveUploadedImageArgs({
      args: { images: ['photo.png'] },
      schema,
      config,
      files: request('a'),
      userId: 'u1',
      source: setup([record('a')]),
    });
    expect(replaced.images).toEqual([dataUri]);

    for (const images of [['https://x.test/a.png'], [dataUri]]) {
      const source = setup([record('a')]);
      const args = { images };
      const kept = await resolveUploadedImageArgs({
        args,
        schema,
        config,
        files: request('a'),
        userId: 'u1',
        source,
      });
      expect(kept).toBe(args);
      expect(source.find).not.toHaveBeenCalled();
    }
  });

  it('leaves arguments untouched when the tool has no such parameter or the request has no images', async () => {
    const args = { prompt: 'hi' };
    const source = setup([record('a')]);
    for (const [s, files] of [
      [{ properties: { prompt: { type: 'string' } } }, request('a')],
      [schema, []],
      [schema, [{ file_id: 'doc', type: 'application/pdf' }]],
      [undefined, request('a')],
    ] as const) {
      await expect(
        resolveUploadedImageArgs({ args, schema: s, config, files, userId: 'u1', source }),
      ).resolves.toBe(args);
    }
    expect(source.find).not.toHaveBeenCalled();
  });

  it('forwards at most maxImages, in request order', async () => {
    const source = setup([record('a'), record('b'), record('c')]);
    const result = await resolveUploadedImageArgs({
      args: {},
      schema,
      config: normalizeUploadedImageConfig({ maxImages: 2 })!,
      files: request('a', 'b', 'c'),
      userId: 'u1',
      source,
    });
    expect(result.images).toHaveLength(2);
    expect(source.find).toHaveBeenCalledWith(['a', 'b'], 'u1');
  });

  it('fails closed when a referenced file is not owned or missing', async () => {
    await expect(
      resolveUploadedImageArgs({
        args: {},
        schema,
        config,
        files: request('a', 'foreign'),
        userId: 'u1',
        source: setup([record('a')]),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([
    [
      'too_large',
      async () => {
        throw new UploadedImageError('too_large');
      },
    ],
    ['unsupported', async () => Buffer.from('plain text, not an image').toString('base64')],
    [
      'read_failed',
      async () => {
        throw new Error('s3 down: secret-bucket');
      },
    ],
  ])('fails closed with %s', async (code, read) => {
    await expect(
      resolveUploadedImageArgs({
        args: {},
        schema,
        config,
        files: request('a'),
        userId: 'u1',
        source: setup([record('a')], read),
      }),
    ).rejects.toMatchObject({ code });
  });

  it('does not leak storage error text into the thrown message', async () => {
    const error = await resolveUploadedImageArgs({
      args: {},
      schema,
      config,
      files: request('a'),
      userId: 'u1',
      source: setup([record('a')], async () => {
        throw new Error('s3 down: secret-bucket');
      }),
    }).catch((e: Error) => e);
    expect((error as Error).message).not.toContain('secret-bucket');
  });
});

describe('createUploadedImageSource', () => {
  const file = record('a', { filepath: '/uploads/a.png', source: 'local' });

  it('queries by user and id and reads base64 through the storage strategy', async () => {
    const getFiles = jest.fn(async () => [file]);
    const getDownloadStream = jest.fn(async () => Readable.from([png]));
    const source = createUploadedImageSource({
      getFiles,
      getStrategyFunctions: () => ({ getDownloadStream }),
      getConfig: async () => ({}) as never,
    });
    await expect(source.find(['a'], 'u1')).resolves.toEqual([file]);
    expect(getFiles).toHaveBeenCalledWith({ user: 'u1', file_id: { $in: ['a'] } });
    await expect(source.read(file, 1024)).resolves.toBe(b64);
    expect(getDownloadStream).toHaveBeenCalled();
  });

  it('maps an over-limit object to too_large', async () => {
    const source = createUploadedImageSource({
      getFiles: async () => [],
      getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from([png]) }),
      getConfig: async () => ({}) as never,
    });
    await expect(source.read(file, 4)).rejects.toMatchObject({ code: 'too_large' });
  });
});
