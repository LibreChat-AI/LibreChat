import express from 'express';
import request from 'supertest';
import { Readable } from 'stream';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { FileResponderDeps } from './serve';
import { createRemoteAgentFileHandler, getRemoteAgentFileUrl } from './remote';
import { createFileResponder } from './serve';

const hour = 60 * 60 * 1000;

const generated = {
  user: 'user-1',
  file_id: 'file-1',
  filename: 'report.html',
  filepath: 'https://bucket.example/report.html?X-Amz-Signature=secret',
  type: 'text/html',
  source: FileSources.s3,
  context: FileContext.execute_code,
};

function download(
  file: object | undefined,
  strategy: ReturnType<FileResponderDeps['getStrategyFunctions']> = {
    getDownloadStream: async () => Readable.from(['bytes']),
    getDownloadURL: async () => 'https://bucket.example/signed',
  },
) {
  const handler = createRemoteAgentFileHandler({
    serveFile: createFileResponder({
      cleanFileName: (name) => name,
      getStrategyFunctions: () => strategy,
      getContentDisposition: (name, disposition) => `${disposition}; filename="${name}"`,
    }),
  });
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { user: { id: 'user-1' }, fileAccess: file && { file } });
    next();
  });
  app.get('/', handler);
  return request(app).get('/?direct=true');
}

describe('getRemoteAgentFileUrl', () => {
  const { DOMAIN_CLIENT } = process.env;
  afterEach(() => {
    if (DOMAIN_CLIENT == null) delete process.env.DOMAIN_CLIENT;
    else process.env.DOMAIN_CLIENT = DOMAIN_CLIENT;
  });

  it('keeps the file id in one segment, below the path LibreChat is served from', () => {
    process.env.DOMAIN_CLIENT = 'https://example.com/chat';
    expect(getRemoteAgentFileUrl('image/../id')).toBe(
      '/chat/api/agents/v1/files/image%2F..%2Fid/content',
    );
  });
});

describe('createRemoteAgentFileHandler', () => {
  it('sends bytes as an attachment, never a storage address', async () => {
    const res = await download(generated);

    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('bytes');
    expect(res.headers).toMatchObject({
      'cache-control': 'private, no-cache',
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="report.html"',
      'x-content-type-options': 'nosniff',
    });
    expect(JSON.stringify(res.headers)).not.toContain('bucket.example');
  });

  it.each([
    ['a generated image', { context: FileContext.image_generation }],
    ['a snapshot of code output', { context: FileContext.execute_code_snapshot }],
    ['a published run artifact', { context: FileContext.run_artifact }],
    [
      'a file an MCP tool returned',
      { context: FileContext.message_attachment, metadata: { mcpFileTransfer: {} } },
    ],
    ['a file that has not expired', { expiredAt: new Date(Date.now() + hour) }],
  ])('sends %s', async (_name, fields) => {
    expect((await download({ ...generated, ...fields })).status).toBe(200);
  });

  it.each([
    ['an upload', { context: FileContext.message_attachment }],
    ['an agent knowledge file', { context: FileContext.agents }],
    ['an avatar', { context: FileContext.avatar }],
    ['a skill file', { context: FileContext.skill_file }],
    ['Assistants API output', { context: FileContext.assistants_output }],
    ['a file without a context', { context: undefined }],
    ['a file of another user, reached through a shared agent', { user: 'user-2' }],
    ['a file without an owner', { user: undefined }],
  ])('refuses %s', async (_name, fields) => {
    expect((await download({ ...generated, ...fields })).status).toBe(403);
  });

  it.each([
    ['the access check passed no file', undefined],
    ['retention has ended', { ...generated, expiredAt: new Date(Date.now() - hour) }],
    ['the upload lifetime has ended', { ...generated, expiresAt: new Date(Date.now() - hour) }],
    ['the deadline cannot be read', { ...generated, expiredAt: 'never' }],
  ])('answers 404 when %s', async (_name, file) => {
    expect((await download(file)).status).toBe(404);
  });

  it('hides the reason when storage fails', async () => {
    const res = await download(generated, {
      getDownloadStream: async () => {
        throw new Error('NoSuchKey users/user-1/report.html');
      },
    });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Internal Server Error',
      message: 'Error downloading file',
    });
    expect(res.headers).not.toHaveProperty('content-disposition');
  });
});
