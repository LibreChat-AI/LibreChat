import express from 'express';
import request from 'supertest';
import { createReadStream } from 'fs';
import { PassThrough, Readable } from 'stream';
import { FileSources } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { FileResponderDeps, ResponderFile, ServeFileOptions } from './serve';
import { createFileResponder } from './serve';

jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));

const file: ResponderFile = {
  file_id: 'file-1',
  filename: 'photo.png',
  filepath: '/images/user/photo.png?v=2',
  type: 'image/png',
  bytes: 3,
};

function app(
  served: Partial<ResponderFile>,
  options: ServeFileOptions,
  strategy: ReturnType<FileResponderDeps['getStrategyFunctions']> = {
    getDownloadStream: async () => Readable.from(['abc']),
  },
) {
  const serve = createFileResponder({
    cleanFileName: (name) => name,
    getStrategyFunctions: () => strategy,
    getContentDisposition: (name, disposition) => `${disposition}; filename="${name}"`,
  });
  return express().get('/', (req, res, next) => {
    serve(req, res, { ...file, ...served }, options).catch(next);
  });
}

describe('createFileResponder', () => {
  it('streams a safe type inline, marked to be revalidated', async () => {
    const getDownloadStream = jest.fn(async () => Readable.from(['abc']));
    const res = await request(app({}, { disposition: 'inline' }, { getDownloadStream })).get('/');

    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({
      'cache-control': 'private, no-cache',
      'content-type': 'image/png',
      'content-disposition': 'inline; filename="photo.png"',
      'x-content-type-options': 'nosniff',
    });
  });

  it('asks Firebase storage for the whole stored download URL', async () => {
    const getDownloadStream = jest.fn(async () => Readable.from(['abc']));
    const filepath =
      'https://firebasestorage.googleapis.com/v0/b/app/o/images%2Fuser%2Fphoto.png?alt=media&token=t';
    const served = { source: FileSources.firebase, filepath };
    await request(app(served, { disposition: 'inline' }, { getDownloadStream })).get('/');

    expect(getDownloadStream).toHaveBeenCalledWith(expect.anything(), filepath);
  });

  it.each(['text/html', 'image/svg+xml', undefined])('never opens %s inline', async (type) => {
    const res = await request(app({ type }, { disposition: 'inline' })).get('/');
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('answers 304 for the copy it has served, and not once the file changed', async () => {
    const { etag } = (await request(app({}, { disposition: 'inline' })).get('/')).headers;
    const again = (served: Partial<ResponderFile>) =>
      request(app(served, { disposition: 'inline' }))
        .get('/')
        .set('If-None-Match', etag);
    expect((await again({})).status).toBe(304);
    expect((await again({ bytes: 4 })).status).toBe(200);
  });

  it('sends kept text as a text file, and 404 without any', async () => {
    const served = { source: FileSources.text, filename: 'notes.md' };
    const sent = await request(app(served, { disposition: 'attachment', text: 'hi' })).get('/');
    expect(sent.text).toBe('hi');
    expect(sent.headers['content-disposition']).toBe('attachment; filename="notes.md.txt"');
    const missing = await request(app(served, { disposition: 'attachment' })).get('/');
    expect(missing.status).toBe(404);
  });

  it('hands out a storage URL only when asked to, and streams when that fails', async () => {
    const getDownloadURL = jest.fn(async () => 'https://storage.example/signed');
    const strategy = { getDownloadURL, getDownloadStream: async () => Readable.from(['abc']) };
    const served = { source: FileSources.s3 };

    const streamed = await request(app(served, { disposition: 'inline' }, strategy)).get('/');
    expect(streamed.status).toBe(200);
    expect(getDownloadURL).not.toHaveBeenCalled();

    const direct = { disposition: 'inline', direct: true } as const;
    const redirected = await request(app(served, direct, strategy)).get('/');
    expect([redirected.status, redirected.headers['cache-control']]).toEqual([302, 'no-store']);

    getDownloadURL.mockRejectedValueOnce(new Error('signing failed'));
    expect((await request(app(served, direct, strategy)).get('/')).status).toBe(200);
  });

  it('names a WebP record stored as photo.png as photo.webp', async () => {
    const res = await request(app({ type: 'image/webp' }, { disposition: 'inline' })).get('/');
    expect(res.headers['content-disposition']).toBe('inline; filename="photo.webp"');
  });

  it('keeps the name of a record whose type fits its ending', async () => {
    const served = { filename: 'photo.jpg', type: 'image/jpeg' };
    const res = await request(app(served, { disposition: 'inline' })).get('/');
    expect(res.headers['content-disposition']).toBe('inline; filename="photo.jpg"');
  });

  it('names a direct storage URL with the download name', async () => {
    const getDownloadURL = jest.fn(async () => 'https://storage.example/signed');
    const strategy = { getDownloadURL, getDownloadStream: async () => Readable.from(['abc']) };
    await request(
      app(
        { source: FileSources.s3, type: 'image/webp' },
        { disposition: 'inline', direct: true },
        strategy,
      ),
    ).get('/');
    expect(getDownloadURL).toHaveBeenCalledWith(
      expect.objectContaining({ customFilename: 'photo.webp', contentType: 'image/webp' }),
    );
  });

  it('answers 501 for storage that cannot be read', async () => {
    expect((await request(app({}, { disposition: 'inline' }, {})).get('/')).status).toBe(501);
  });

  it('keeps the process up when the client leaves before a missing file opens', async () => {
    const stream = createReadStream('/nonexistent/librechat-missing.png');
    const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    const serve = createFileResponder({
      cleanFileName: (name) => name,
      getStrategyFunctions: () => ({ getDownloadStream: async () => stream }),
      getContentDisposition: (name) => name,
    });
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    res.once('pipe', () => res.destroy());

    await serve({ headers: {} } as Request, res as object as Response, file, {
      disposition: 'inline',
    });
    await expect(closed).resolves.toBeUndefined();
  });
});
