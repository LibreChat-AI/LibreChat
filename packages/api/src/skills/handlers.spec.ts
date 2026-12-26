import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { Readable } from 'stream';
import { promises as fs } from 'fs';
import { SKILL_LEARNING_AUTHOR_ONLY } from 'librechat-data-provider';
import type { ISkillFile } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { SkillDeletionProgress } from './deletion';
import type { SkillsHandlersDeps } from './handlers';
import type { ServerRequest } from '~/types';
import {
  createOwnedBlobFileDeleter,
  extractAzureBlobPath,
  extractFirebaseBlobPath,
} from '~/storage/ownedBlobDelete';
import { getContentDisposition } from '~/api/server/utils/files';
import { createLocalFileDeleter } from '~/storage/local';
import { createSkillsHandlers } from './handlers';

function mockResponse(): Response {
  const res = {} as Response;
  res.status = jest.fn(() => res) as Response['status'];
  res.json = jest.fn(() => res) as Response['json'];
  return res;
}

describe('skill file raw download', () => {
  it.each([
    ['отчёт.txt', 'text/plain', 'attachment'],
    ['报告.pdf', 'application/pdf', 'attachment'],
    ['схема.png', 'image/png', 'inline'],
    ['é "quoted".txt', 'text/plain', 'attachment'],
  ])('serves %s', async (filename, mimeType, disposition) => {
    const handlers = createSkillsHandlers({
      getContentDisposition,
      getSkillFileByPath: async () => ({
        filename,
        mimeType,
        source: 'local',
        filepath: '/uploads/file',
      }),
      getStrategyFunctions: () => ({ getDownloadStream: async () => Readable.from(['body']) }),
    } as unknown as SkillsHandlersDeps);
    const app = express();
    app.get('/skills/:id/files/:relativePath', async (req, res) => {
      await handlers.downloadFile(req as ServerRequest, res);
    });

    const response = await request(app).get('/skills/id/files/file?raw=true').expect(200);

    const header = response.headers['content-disposition'];
    expect(header.startsWith(`${disposition}; filename="`)).toBe(true);
    expect(decodeURIComponent(header.split("filename*=UTF-8''")[1])).toBe(filename);
  });
});

describe('skill delete handler', () => {
  function deletionHarness() {
    const id = new Types.ObjectId().toString();
    const complete: SkillDeletionProgress = {
      found: true,
      deleted: true,
      skillAbsent: true,
      cleanupComplete: true,
      failedSteps: [],
    };
    const deps = {
      deleteSkillById: jest.fn(async () => complete),
      isValidObjectIdString: jest.fn(() => true),
    };
    return { id, deps };
  }

  it('delegates deletion through the claimed service before returning success', async () => {
    const { id, deps } = deletionHarness();
    const handlers = createSkillsHandlers(deps as unknown as SkillsHandlersDeps);
    const req = { params: { id } } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(deps.deleteSkillById).toHaveBeenCalledWith(id);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: true });
  });

  it('leaves the deletion pending when non-file cleanup is incomplete', async () => {
    const { id, deps } = deletionHarness();
    deps.deleteSkillById.mockResolvedValueOnce({
      found: true,
      deleted: false,
      skillAbsent: false,
      cleanupComplete: false,
      failedSteps: ['permissions'],
    });
    const handlers = createSkillsHandlers(deps as unknown as SkillsHandlersDeps);
    const req = { params: { id } } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: false });
  });

  it('says when cleanup is turned off rather than unfinished', async () => {
    const { id, deps } = deletionHarness();
    deps.deleteSkillById.mockResolvedValueOnce({
      found: true,
      deleted: false,
      skillAbsent: false,
      cleanupComplete: false,
      cleanupDeferred: true,
      failedSteps: [],
    });
    const handlers = createSkillsHandlers(deps as unknown as SkillsHandlersDeps);
    const req = { params: { id } } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id,
      deleted: true,
      cleanupComplete: false,
      cleanupDeferred: true,
    });
  });

  it('reports pending cleanup when another worker holds the claim', async () => {
    const { id, deps } = deletionHarness();
    deps.deleteSkillById.mockResolvedValueOnce({
      found: true,
      deleted: false,
      skillAbsent: false,
      cleanupComplete: false,
      failedSteps: [],
    });
    const handlers = createSkillsHandlers(deps as unknown as SkillsHandlersDeps);
    const req = { params: { id } } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(deps.deleteSkillById).toHaveBeenCalledWith(id);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: false });
  });
});

describe.each([
  {
    source: 'azure_blob',
    filepath: 'https://example.blob.core.windows.net/files/uploads/author-1/file.txt',
    extractPath: (url: string) => extractAzureBlobPath(url, 'files'),
  },
  {
    source: 'firebase',
    filepath: 'https://firebasestorage.googleapis.com/v0/b/bucket/o/uploads%2Fauthor-1%2Ffile.txt',
    extractPath: extractFirebaseBlobPath,
  },
])(
  'cross-author Skill file deletion through $source storage',
  ({ source, filepath, extractPath }) => {
    it('deletes with the persisted author while the manager remains the requester', async () => {
      const skillId = new Types.ObjectId().toString();
      const file = {
        file_id: 'file-1',
        filepath,
        source,
        author: new Types.ObjectId(),
        relativePath: 'references/file.txt',
      } as ISkillFile & { _id: Types.ObjectId };
      const ownerId = file.author.toString();
      const ownedFilepath = filepath.replace('author-1', ownerId);
      file.filepath = ownedFilepath;
      const deleteBlob = jest.fn().mockResolvedValue(undefined);
      const deleteRagFile = jest.fn().mockResolvedValue(undefined);
      const storageDelete = createOwnedBlobFileDeleter({
        extractPath,
        deleteBlob,
        deleteRagFile,
        isMissing: () => false,
      });
      const deleteSkillFile = jest.fn().mockResolvedValue({ deleted: true });
      const storageDeleteSpy = jest.fn(storageDelete);
      const handlers = createSkillsHandlers({
        getSkillById: jest
          .fn()
          .mockResolvedValue({ _id: new Types.ObjectId(skillId), source: 'inline' }),
        getSkillFileByPath: jest.fn().mockResolvedValue(file),
        getStrategyFunctions: jest.fn(() => ({ deleteFile: storageDeleteSpy })),
        deleteSkillFile,
      } as unknown as SkillsHandlersDeps);
      const req = {
        params: { id: skillId, relativePath: 'references/file.txt' },
        user: { id: 'manager-1', tenantId: 'tenant-1' },
      } as unknown as ServerRequest;
      const res = mockResponse();

      await handlers.deleteFile(req, res);

      expect(deleteBlob).toHaveBeenCalledWith(`uploads/${ownerId}/file.txt`);
      expect(deleteRagFile).toHaveBeenCalledWith({
        userId: ownerId,
        file: expect.objectContaining({ user: ownerId }),
      });
      expect(deleteSkillFile).toHaveBeenCalledWith(skillId, 'references/file.txt', 'file-1');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(storageDeleteSpy.mock.calls[0][0]).toMatchObject({
        user: { id: ownerId, tenantId: 'tenant-1' },
      });
      expect(req.user).toEqual({ id: 'manager-1', tenantId: 'tenant-1' });
    });
  },
);

describe('Skill file storage ownership', () => {
  it('deletes a loaded cross-author Local file without changing the authenticated request', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-owner-'));
    try {
      const author = new Types.ObjectId();
      const ownerId = author.toString();
      const uploads = path.join(root, 'uploads');
      const diskPath = path.join(uploads, ownerId, 'file.txt');
      await fs.mkdir(path.dirname(diskPath), { recursive: true });
      await fs.writeFile(diskPath, 'contents');
      const file = {
        file_id: 'file-1',
        filepath: `/uploads/${ownerId}/file.txt`,
        source: 'local',
        author,
      } as ISkillFile & { _id: Types.ObjectId };
      const deleteRagFile = jest.fn().mockResolvedValue(undefined);
      const storageDelete = createLocalFileDeleter({
        deleteRagFile,
        logger: { warn: jest.fn(), error: jest.fn() },
      });
      const handlers = createSkillsHandlers({
        getSkillById: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), source: 'inline' }),
        getSkillFileByPath: jest.fn().mockResolvedValue(file),
        getStrategyFunctions: () => ({ deleteFile: storageDelete }),
        deleteSkillFile: jest.fn().mockResolvedValue({ deleted: true }),
      } as unknown as SkillsHandlersDeps);
      const req = {
        params: { id: new Types.ObjectId().toString(), relativePath: 'file.txt' },
        user: { id: 'manager-1', tenantId: 'tenant-1' },
        config: { paths: { uploads, publicPath: path.join(root, 'public') } },
      } as unknown as ServerRequest;
      const res = mockResponse();

      await handlers.deleteFile(req, res);

      await expect(fs.access(diskPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(deleteRagFile).toHaveBeenCalledWith({
        userId: ownerId,
        file: expect.objectContaining({ user: ownerId }),
      });
      expect(req.user).toEqual({ id: 'manager-1', tenantId: 'tenant-1' });
      expect(res.status).toHaveBeenCalledWith(200);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, ''])(
    'does not fall back to the manager for a missing author (%s)',
    async (author) => {
      const deleteBlob = jest.fn();
      const deleteSkillFile = jest.fn();
      const handlers = createSkillsHandlers({
        getSkillById: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), source: 'inline' }),
        getSkillFileByPath: jest.fn().mockResolvedValue({
          file_id: 'file-1',
          filepath: '/uploads/manager-1/file.txt',
          source: 'local',
          author,
        }),
        getStrategyFunctions: () => ({ deleteFile: deleteBlob }),
        deleteSkillFile,
      } as unknown as SkillsHandlersDeps);
      const req = {
        params: { id: new Types.ObjectId().toString(), relativePath: 'file.txt' },
        user: { id: 'manager-1' },
      } as unknown as ServerRequest;
      const res = mockResponse();

      await handlers.deleteFile(req, res);

      expect(deleteBlob).not.toHaveBeenCalled();
      expect(deleteSkillFile).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(500);
    },
  );
});

describe('skill create handler', () => {
  it('retries dependent cleanup after owner permission setup fails', async () => {
    const skillId = new Types.ObjectId();
    const deleteSkill = jest
      .fn()
      .mockResolvedValueOnce({
        deleted: true,
        skillAbsent: true,
        cleanupComplete: false,
        failedCleanupSteps: ['permissions'],
      })
      .mockResolvedValueOnce({
        deleted: false,
        skillAbsent: true,
        cleanupComplete: true,
        failedCleanupSteps: [],
      });
    const handlers = createSkillsHandlers({
      createSkill: jest.fn(async () => ({
        skill: { _id: skillId, name: 'permission-failure' },
        warnings: [],
      })),
      grantPermission: jest.fn(async () => {
        throw new Error('permission unavailable');
      }),
      deleteSkill,
    } as unknown as SkillsHandlersDeps);
    const req = {
      body: { name: 'permission-failure', description: 'Rollback test', body: '# Test' },
      user: { id: 'user-1', _id: new Types.ObjectId(), name: 'Test User' },
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.create(req, res);

    expect(deleteSkill).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('skill patch handler', () => {
  it.each(['github', 'notion'] as const)('rejects edits to a %s-managed skill', async (source) => {
    const skillId = new Types.ObjectId();
    const updateSkill = jest.fn();
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => ({ _id: skillId, name: 'managed', source })),
      updateSkill,
    } as unknown as SkillsHandlersDeps);
    const req = {
      params: { id: skillId.toString() },
      body: { expectedVersion: 1, body: '# Edited' },
      user: { id: 'user-1' },
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.patch(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(updateSkill).not.toHaveBeenCalled();
  });
});

describe('skill file delete handler', () => {
  const id = new Types.ObjectId().toString();
  const file = {
    _id: new Types.ObjectId(),
    file_id: 'file-revision',
    relativePath: 'references/guide.md',
    filepath: '/uploads/guide.md',
    source: 'local',
    author: new Types.ObjectId(),
    tenantId: 'tenant-1',
  } as ISkillFile & { _id: Types.ObjectId };
  const req = {
    params: { id, relativePath: 'references/guide.md' },
    user: { id: 'manager-1', tenantId: 'tenant-1' },
  } as unknown as ServerRequest;

  it('waits for blob cleanup before conditionally deleting the file record', async () => {
    let releaseBlob!: () => void;
    let markBlobStarted!: () => void;
    const blobStarted = new Promise<void>((resolve) => {
      markBlobStarted = resolve;
    });
    const deleteBlob = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseBlob = resolve;
          markBlobStarted();
        }),
    );
    const deleteSkillFile = jest.fn(async () => ({ deleted: true }));
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => ({ _id: new Types.ObjectId(id), source: 'inline' })),
      getSkillFileByPath: jest.fn(async () => file),
      deleteSkillFile,
      getStrategyFunctions: jest.fn(() => ({ deleteFile: deleteBlob })),
    } as unknown as SkillsHandlersDeps);
    const res = mockResponse();

    const pending = handlers.deleteFile(req, res);
    await blobStarted;
    expect(deleteSkillFile).not.toHaveBeenCalled();
    releaseBlob();
    await pending;

    expect(deleteSkillFile).toHaveBeenCalledWith(id, 'references/guide.md', 'file-revision');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('keeps the file record retryable when blob cleanup fails', async () => {
    const deleteSkillFile = jest.fn();
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => ({ _id: new Types.ObjectId(id), source: 'inline' })),
      getSkillFileByPath: jest.fn(async () => file),
      deleteSkillFile,
      getStrategyFunctions: jest.fn(() => ({
        deleteFile: jest.fn(async () => {
          throw new Error('storage unavailable');
        }),
      })),
    } as unknown as SkillsHandlersDeps);
    const res = mockResponse();

    await handlers.deleteFile(req, res);

    expect(deleteSkillFile).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('reports a conflict when a concurrent writer replaces the path', async () => {
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => ({ _id: new Types.ObjectId(id), source: 'inline' })),
      getSkillFileByPath: jest.fn(async () => file),
      deleteSkillFile: jest.fn(async () => ({ deleted: false })),
      getStrategyFunctions: jest.fn(() => ({ deleteFile: jest.fn(async () => undefined) })),
    } as unknown as SkillsHandlersDeps);
    const res = mockResponse();

    await handlers.deleteFile(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('reports a conflict when whole-Skill deletion starts before the file row is removed', async () => {
    const deleteBlob = jest.fn(async () => undefined);
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => ({ _id: new Types.ObjectId(id), source: 'inline' })),
      getSkillFileByPath: jest.fn(async () => file),
      deleteSkillFile: jest.fn(async () => {
        throw Object.assign(new Error('Skill is being deleted'), { code: 'SKILL_DELETING' });
      }),
      getStrategyFunctions: jest.fn(() => ({ deleteFile: deleteBlob })),
    } as unknown as SkillsHandlersDeps);
    const res = mockResponse();

    await handlers.deleteFile(req, res);

    expect(deleteBlob).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: 'SKILL_DELETING' });
  });

  it.each(['github', 'notion'] as const)(
    'rejects deleting a file from a %s-managed skill',
    async (source) => {
      const deleteBlob = jest.fn();
      const deleteSkillFile = jest.fn();
      const handlers = createSkillsHandlers({
        getSkillById: jest.fn(async () => ({
          _id: new Types.ObjectId(id),
          name: 'managed',
          source,
        })),
        getSkillFileByPath: jest.fn(async () => file),
        deleteSkillFile,
        getStrategyFunctions: jest.fn(() => ({ deleteFile: deleteBlob })),
      } as unknown as SkillsHandlersDeps);
      const res = mockResponse();

      await handlers.deleteFile(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Externally managed skill files are read-only',
      });
      expect(deleteBlob).not.toHaveBeenCalled();
      expect(deleteSkillFile).not.toHaveBeenCalled();
    },
  );
});

describe('skill patch handler learning mode', () => {
  const author = new Types.ObjectId();
  const skill = {
    _id: new Types.ObjectId(),
    name: 'learner',
    description: 'A skill whose learning mode is under test.',
    body: 'Instructions',
    author,
    authorName: 'Author',
    version: 3,
    source: 'inline',
    fileCount: 0,
    alwaysApply: false,
    tenantId: 'tenant-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  function patch(user: { id: string; tenantId?: string }, body: Record<string, unknown>) {
    const updateSkill = jest.fn(async ({ update }) => ({
      status: 'updated' as const,
      skill: { ...skill, ...update, version: 4 },
      warnings: [],
    }));
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn(async () => skill),
      hasPublicPermission: jest.fn(async () => false),
      updateSkill,
    } as unknown as SkillsHandlersDeps);
    const req = {
      params: { id: skill._id.toString() },
      body: { expectedVersion: 3, ...body },
      user,
    } as unknown as ServerRequest;
    const res = mockResponse();
    return { updateSkill, res, run: () => handlers.patch(req, res) };
  }

  it('lets the author choose a mode', async () => {
    const { res, run } = patch(
      { id: author.toString(), tenantId: 'tenant-1' },
      { learning: 'review' },
    );

    await run();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ learning: 'review' }));
  });

  it.each([
    [
      'an editor who is not the author',
      { id: new Types.ObjectId().toString(), tenantId: 'tenant-1' },
    ],
    ['the author id in another tenant', { id: author.toString(), tenantId: 'tenant-2' }],
  ])('refuses the whole request from %s', async (_label, user) => {
    const { updateSkill, res, run } = patch(user, { learning: 'automatic', body: 'Rewritten' });

    await run();

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: SKILL_LEARNING_AUTHOR_ONLY }),
    );
    expect(updateSkill).not.toHaveBeenCalled();
  });

  it('leaves an editor free to make ordinary edits', async () => {
    const { res, run } = patch(
      { id: new Types.ObjectId().toString(), tenantId: 'tenant-1' },
      { body: 'Rewritten' },
    );

    await run();

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('skill file download handler', () => {
  const skillId = new Types.ObjectId().toString();
  const baseFile = {
    file_id: 'file-1',
    filepath: '/uploads/author-1/file-1__guide.txt',
    filename: 'guide.txt',
    relativePath: 'references/guide.txt',
    mimeType: 'text/plain',
    bytes: 12,
    source: 'local',
    author: new Types.ObjectId(),
  } as ISkillFile & { _id: Types.ObjectId };

  it.each([
    ['local disk ENOENT', 'local', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })],
    [
      'S3 NoSuchKey',
      's3',
      Object.assign(new Error('The specified key does not exist.'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      }),
    ],
    [
      'Azure BlobNotFound',
      'azure_blob',
      Object.assign(new Error('BlobNotFound'), { code: 'BlobNotFound', statusCode: 404 }),
    ],
    [
      'Firebase 404',
      'firebase',
      Object.assign(new Error('Request failed with status code 404'), {
        response: { status: 404 },
      }),
    ],
    [
      'CloudFront 404',
      'cloudfront',
      Object.assign(new Error('CloudFront returned 404 Not Found'), { status: 404 }),
    ],
  ])(
    'returns 404 in JSON mode when backing object is missing (%s)',
    async (_label, source, err) => {
      const handlers = createSkillsHandlers({
        getSkillFileByPath: jest.fn(async () => ({ ...baseFile, source })),
        getStrategyFunctions: () => ({
          getDownloadStream: async () => {
            throw err;
          },
        }),
      } as unknown as SkillsHandlersDeps);
      const req = {
        params: { id: skillId, relativePath: 'references/guide.txt' },
        query: {},
        user: { id: 'user-1' },
      } as unknown as ServerRequest;
      const res = mockResponse();

      await handlers.downloadFile(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Skill file not found' });
    },
  );

  it('returns 404 in raw mode when local read stream emits ENOENT before headers are sent', async () => {
    const stream = new Readable({
      read() {
        process.nextTick(() => {
          this.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        });
      },
    });
    const handlers = createSkillsHandlers({
      getSkillFileByPath: jest.fn(async () => baseFile),
      getStrategyFunctions: () => ({
        getDownloadStream: async () => stream,
      }),
      getContentDisposition: (name: string, disp: string) => `${disp}; filename="${name}"`,
    } as unknown as SkillsHandlersDeps);
    const req = {
      params: { id: skillId, relativePath: 'references/guide.txt' },
      query: { raw: 'true' },
      user: { id: 'user-1' },
    } as unknown as ServerRequest;
    const res = {
      ...mockResponse(),
      headersSent: false,
      setHeader: jest.fn(),
      removeHeader: jest.fn(),
      once: jest.fn(),
      on: jest.fn(),
      emit: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
    } as unknown as Response;

    await handlers.downloadFile(req, res);
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Skill file not found' });
  });

  it.each([
    [
      'storage unreachable ECONNREFUSED',
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    ],
    ['permission denied EACCES', Object.assign(new Error('EACCES'), { code: 'EACCES' })],
    [
      'S3 missing bucket NoSuchBucket',
      Object.assign(new Error('The specified bucket does not exist'), {
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      }),
    ],
    [
      'Azure missing container ContainerNotFound',
      Object.assign(new Error('ContainerNotFound'), {
        code: 'ContainerNotFound',
        statusCode: 404,
      }),
    ],
    [
      'upstream 503',
      Object.assign(new Error('Service Unavailable'), { response: { status: 503 } }),
    ],
  ])('keeps 500 when storage fails operationally (%s)', async (_label, err) => {
    const handlers = createSkillsHandlers({
      getSkillFileByPath: jest.fn(async () => baseFile),
      getStrategyFunctions: () => ({
        getDownloadStream: async () => {
          throw err;
        },
      }),
    } as unknown as SkillsHandlersDeps);
    const req = {
      params: { id: skillId, relativePath: 'references/guide.txt' },
      query: {},
      user: { id: 'user-1' },
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.downloadFile(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Error downloading skill file' });
  });
});
