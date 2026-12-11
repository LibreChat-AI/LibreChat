import express from 'express';
import request from 'supertest';
import { Readable } from 'node:stream';
import { FileSources, PermissionBits, ResourceType } from 'librechat-data-provider';
import { createAzurePrivateHandlers } from './azurePrivate';

const base = 'https://account.blob.core.windows.net/files';
const filepath = `${base}/images/u1/avatar-123.gif?manual=true`;

function fixture(isPrivate = true) {
  const download = jest
    .fn()
    .mockImplementation(async () => ({ readableStreamBody: Readable.from(Buffer.from('GIF89a')) }));
  const getBlockBlobClient = jest.fn().mockReturnValue({ download });
  const getContainer = jest
    .fn()
    .mockResolvedValue({ url: `${base}?sv=secret&sig=secret`, getBlockBlobClient });
  const getUser = jest.fn().mockResolvedValue({ avatar: filepath, tenantId: 'tenant' });
  const getAgent = jest.fn().mockResolvedValue({
    _id: 'agent-object',
    author: 'u2',
    tenantId: 'tenant',
    avatar: { source: FileSources.azure_blob, filepath },
  });
  const checkPermission = jest.fn().mockResolvedValue(true);
  const handlers = createAzurePrivateHandlers({
    isPrivate: () => isPrivate,
    getContainer,
    getUser,
    getAgent,
    checkPermission,
    log: jest.fn(),
  });
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 'u1', role: 'USER', tenantId: 'tenant' } as typeof req.user;
    next();
  });
  app.get(
    '/file/:file_id',
    (req, _res, next) => {
      (req as typeof req & { fileAccess: { file: object } }).fileAccess = {
        file: { source: FileSources.azure_blob, filepath, type: 'image/gif' },
      };
      next();
    },
    handlers.file,
  );
  app.get('/user/:user_id/avatar', handlers.user);
  app.get('/agent/:agent_id/avatar', handlers.agent);
  return { app, getBlockBlobClient, getContainer, getUser, getAgent, checkPermission, download };
}

describe('private Azure images', () => {
  it('streams an authorized file from the configured container with safe headers', async () => {
    const { app, getBlockBlobClient } = fixture();
    const res = await request(app).get('/file/f1');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^image\/gif/);
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(getBlockBlobClient).toHaveBeenCalledWith('images/u1/avatar-123.gif');
  });
  it('uses the current avatar, never a client URL or another user path', async () => {
    const { app, getUser, getBlockBlobClient } = fixture();
    expect((await request(app).get('/user/u1/avatar?url=https://evil.test')).status).toBe(200);
    expect(getUser).toHaveBeenCalledWith('u1');
    expect(getBlockBlobClient).toHaveBeenCalledWith('images/u1/avatar-123.gif');
    expect((await request(app).get('/user/u2/avatar')).status).toBe(404);
  });
  it('requires agent view and tenant permission before blob access', async () => {
    const { app, checkPermission, getBlockBlobClient, getAgent } = fixture();
    checkPermission.mockResolvedValueOnce(false);
    expect((await request(app).get('/agent/a1/avatar')).status).toBe(404);
    expect(getBlockBlobClient).not.toHaveBeenCalled();
    expect(checkPermission).toHaveBeenCalledWith({
      userId: 'u1',
      role: 'USER',
      resourceType: ResourceType.AGENT,
      resourceId: 'agent-object',
      requiredPermission: PermissionBits.VIEW,
    });
    getAgent.mockResolvedValueOnce({
      _id: 'agent-object',
      author: 'u1',
      tenantId: 'other',
      avatar: { source: FileSources.azure_blob, filepath },
    });
    expect((await request(app).get('/agent/a1/avatar')).status).toBe(404);
    expect((await request(app).get('/agent/a1/avatar')).status).toBe(200);
  });
  it('falls back without storage access in public mode or for a foreign avatar URL', async () => {
    const publicMode = fixture(false);
    expect((await request(publicMode.app).get('/file/f1')).status).toBe(404);
    expect((await request(publicMode.app).get('/user/u1/avatar')).status).toBe(404);
    expect(publicMode.getContainer).not.toHaveBeenCalled();
    const foreign = fixture();
    foreign.getUser.mockResolvedValueOnce({
      avatar: 'https://other.blob.core.windows.net/files/images/u1/avatar.gif',
      tenantId: 'tenant',
    });
    expect((await request(foreign.app).get('/user/u1/avatar')).status).toBe(404);
    expect(foreign.download).not.toHaveBeenCalled();
  });
});
