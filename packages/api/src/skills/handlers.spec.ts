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
      removed: true,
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
    const productTracker = jest.fn();
    const req = {
      params: { id },
      productTracking: { enabled: true },
      productTracker,
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(deps.deleteSkillById).toHaveBeenCalledWith(id);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: true });
    expect(productTracker).toHaveBeenCalledWith({
      name: 'librechat.skills.removed',
      feature: 'skills',
      skillId: id,
    });
  });

  it('does not report removal again when completed cleanup is retried', async () => {
    const { id, deps } = deletionHarness();
    deps.deleteSkillById.mockResolvedValueOnce({
      found: true,
      deleted: true,
      skillAbsent: true,
      cleanupComplete: true,
      failedSteps: [],
    });
    const productTracker = jest.fn();
    const handlers = createSkillsHandlers(deps as unknown as SkillsHandlersDeps);
    await handlers.delete(
      {
        params: { id },
        productTracking: { enabled: true },
        productTracker,
      } as unknown as ServerRequest,
      mockResponse(),
    );
    expect(productTracker).not.toHaveBeenCalled();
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
    const productTracker = jest.fn();
    const req = {
      params: { id },
      productTracking: { enabled: true },
      productTracker,
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: false });
    expect(productTracker).not.toHaveBeenCalled();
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
    const productTracker = jest.fn();
    const req = {
      params: { id },
      productTracking: { enabled: true },
      productTracker,
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.delete(req, res);

    expect(deps.deleteSkillById).toHaveBeenCalledWith(id);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id, deleted: true, cleanupComplete: false });
    expect(productTracker).not.toHaveBeenCalled();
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
    const productTracker = jest.fn();
    const req = {
      productTracking: { enabled: true },
      productTracker,
      body: { name: 'permission-failure', description: 'Rollback test', body: '# Test' },
      user: { id: 'user-1', _id: new Types.ObjectId(), name: 'Test User' },
    } as unknown as ServerRequest;
    const res = mockResponse();

    await handlers.create(req, res);

    expect(deleteSkill).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(productTracker).not.toHaveBeenCalled();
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
    const deleteBlob = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseBlob = resolve;
        }),
    );
    const deleteSkillFile = jest.fn(async () => ({ deleted: true }));
    const handlers = createSkillsHandlers({
      getSkillFileByPath: jest.fn(async () => file),
      deleteSkillFile,
      getStrategyFunctions: jest.fn(() => ({ deleteFile: deleteBlob })),
    } as unknown as SkillsHandlersDeps);
    const res = mockResponse();

    const pending = handlers.deleteFile(req, res);
    await Promise.resolve();
    expect(deleteSkillFile).not.toHaveBeenCalled();
    releaseBlob();
    await pending;

    expect(deleteSkillFile).toHaveBeenCalledWith(id, 'references/guide.md', 'file-revision');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('keeps the file record retryable when blob cleanup fails', async () => {
    const deleteSkillFile = jest.fn();
    const handlers = createSkillsHandlers({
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

it.each(['create', 'patch'] as const)(
  '%s retains the business version but exports only the stable skill identity',
  async (operation) => {
    const skill = {
      _id: new Types.ObjectId(),
      author: new Types.ObjectId(),
      name: 'private-skill',
      description: 'private description',
      body: 'private body',
      version: 7,
      source: 'inline',
    };
    const updateSkill = jest.fn().mockResolvedValue({ status: 'updated', skill, warnings: [] });
    const handlers = createSkillsHandlers({
      getSkillById: jest.fn().mockResolvedValue(skill),
      createSkill: jest.fn().mockResolvedValue({ skill, warnings: [] }),
      grantPermission: jest.fn().mockResolvedValue(undefined),
      updateSkill,
    } as unknown as SkillsHandlersDeps);
    const productTracker = jest.fn();
    const req = {
      user: { id: skill.author.toString() },
      params: { id: skill._id.toString() },
      body: { name: skill.name, description: skill.description, expectedVersion: 6 },
      productTracking: { enabled: true },
      productTracker,
    } as unknown as ServerRequest;
    const res = mockResponse();
    if (operation === 'patch') {
      await handlers.patch(req, res, { includePublicStatus: false });
      expect(updateSkill).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 6 }));
    } else {
      await handlers.create(req, res);
    }
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ version: 7 }));
    expect(productTracker).toHaveBeenCalledWith({
      name: operation === 'create' ? 'librechat.skills.added' : 'librechat.skills.updated',
      feature: 'skills',
      skillId: skill._id.toString(),
      source: 'inline',
    });
  },
);
