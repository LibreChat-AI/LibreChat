import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import type { AgentPictureStorage } from './replaced';
import {
  createAgentPictures,
  deleteReplacedAvatar,
  deleteStoredAvatar,
  replaceAgentAvatar,
} from './replaced';
import { createOwnedBlobFileDeleter, extractFirebaseBlobPath } from './ownedBlobDelete';
import { createLocalFileDeleter } from './local';
import { avatarFileName } from './avatar';

const userId = 'user-1';

/** Local pictures need nothing from storage but a way to delete them. */
const cleanup = (removed: string[]) =>
  createAgentPictures({
    getDeleter: () => async (_: unknown, file: { filepath: string }) => removed.push(file.filepath),
  } as unknown as AgentPictureStorage).clean();

describe('deleteReplacedAvatar', () => {
  let root: string;
  let folder: string;
  const deleter = createLocalFileDeleter({
    deleteRagFile: async () => true,
    logger: { warn: jest.fn(), error: jest.fn() },
  });

  const run = (previous: string, next: string) =>
    deleteReplacedAvatar({
      previous,
      next,
      user: { id: userId },
      config: { paths: { publicPath: root, uploads: path.join(root, 'uploads') } } as never,
      strategy: 'local',
      getDeleter: () => deleter as never,
    });

  const create = async (name: string) => {
    const file = path.join(folder, name);
    await fs.writeFile(file, 'x');
    return file;
  };

  const exists = (file: string) =>
    fs.access(file).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'avatar-'));
    folder = path.join(root, 'images', userId);
    await fs.mkdir(folder, { recursive: true });
  });

  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  it('deletes the previous avatar file', async () => {
    const file = await create('avatar-1.png');
    await run(`/images/${userId}/avatar-1.png?manual=true`, `/images/${userId}/avatar-2.png`);
    expect(await exists(file)).toBe(false);
  });

  it('keeps a file the new address still names', async () => {
    const file = await create('avatar-1.png');
    await run(`/images/${userId}/avatar-1.png?manual=true`, `/images/${userId}/avatar-1.png`);
    expect(await exists(file)).toBe(true);
  });

  it.each(['photo.png', 'agent-a1-avatar-1.png'])('keeps %s', async (name) => {
    const file = await create(name);
    await run(`/images/${userId}/${name}`, `/images/${userId}/avatar-2.png`);
    expect(await exists(file)).toBe(true);
  });

  it('leaves outside addresses and other folders alone', async () => {
    const getDeleter = jest.fn();
    for (const previous of ['https://avatars.example.com/u/1?v=4', '/images/user-2/avatar-1.png']) {
      await deleteReplacedAvatar({
        previous,
        next: `/images/${userId}/avatar-2.png`,
        user: { id: userId },
        strategy: 's3',
        getDeleter,
      });
    }
    expect(getDeleter).not.toHaveBeenCalled();
  });

  it('deletes a Firebase avatar, whose object name is encoded in the address', async () => {
    const deleted: string[] = [];
    const deleteFirebase = createOwnedBlobFileDeleter({
      extractPath: extractFirebaseBlobPath,
      deleteBlob: async (blobPath) => deleted.push(blobPath),
      isMissing: () => false,
      deleteRagFile: async () => true,
    });
    const base = 'https://firebasestorage.googleapis.com/v0/b/bucket/o/images%2F';

    await deleteReplacedAvatar({
      previous: `${base}${userId}%2Favatar-1.png?alt=media&token=t?manual=true`,
      next: `${base}${userId}%2Favatar-2.png?alt=media&token=u?manual=true`,
      user: { id: userId },
      strategy: 'firebase',
      getDeleter: () => deleteFirebase as never,
    });

    expect(deleted).toEqual([`images/${userId}/avatar-1.png`]);
  });

  it('deletes nothing when no new avatar was saved', async () => {
    const getDeleter = jest.fn();
    await deleteReplacedAvatar({
      previous: `/images/${userId}/avatar-1.png`,
      next: undefined,
      user: { id: userId },
      strategy: 'local',
      getDeleter,
    });
    expect(getDeleter).not.toHaveBeenCalled();
  });

  it('does not throw when the delete fails', async () => {
    await expect(
      deleteStoredAvatar({
        previous: `/images/${userId}/avatar-1.png`,
        user: { id: userId },
        strategy: 'local',
        getDeleter: () => async () => {
          throw new Error('unavailable');
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe('replaceAgentAvatar', () => {
  const storageCases = [
    [
      'local',
      `/images/${userId}/agent-a1-avatar-1000.png?manual=false`,
      `/images/${userId}/agent-a1-avatar-2000.png?manual=false`,
    ],
    [
      's3',
      `https://bucket.s3.amazonaws.com/avatars/${userId}/agent-a1-avatar-1000.png?X-Amz-Signature=a`,
      `https://bucket.s3.amazonaws.com/avatars/${userId}/agent-a1-avatar-2000.png?X-Amz-Signature=b`,
    ],
    [
      'cloudfront',
      `https://cdn.example.com/avatars/${userId}/agent-a1-avatar-1000.png`,
      `https://cdn.example.com/avatars/${userId}/agent-a1-avatar-2000.png`,
    ],
    [
      'azure_blob',
      `https://account.blob.core.windows.net/files/images/${userId}/agent-a1-avatar-1000.png?manual=false`,
      `https://account.blob.core.windows.net/files/images/${userId}/agent-a1-avatar-2000.png?manual=false`,
    ],
    [
      'firebase',
      `https://firebasestorage.googleapis.com/v0/b/bucket/o/images%2F${userId}%2Fagent-a1-avatar-1000.png?alt=media&token=a?manual=false`,
      `https://firebasestorage.googleapis.com/v0/b/bucket/o/images%2F${userId}%2Fagent-a1-avatar-2000.png?alt=media&token=b?manual=false`,
    ],
  ] as const;

  it.each(storageCases)(
    'keeps the previous %s avatar and discards only an unsaved upload',
    async (source, previousPath, nextPath) => {
      const order: string[] = [];
      const deleteFile = jest.fn(async (_req, file: { filepath: string }) => {
        order.push(`delete:${file.filepath}`);
      });

      const saved = await replaceAgentAvatar({
        req: {},
        agentId: 'agent-a1',
        previous: { filepath: previousPath, source },
        next: { filepath: nextPath, source },
        userId,
        updateAgent: async (data) => {
          order.push(`update:${data.avatar.filepath}`);
          return { id: 'agent-a1', avatar: data.avatar };
        },
        getAgent: async () => ({ avatar: { filepath: nextPath, source } }),
        getDeleter: () => deleteFile,
      });

      expect(saved.avatar).toEqual({ filepath: nextPath, source });
      expect(order).toEqual([`update:${nextPath}`]);

      deleteFile.mockClear();

      await expect(
        replaceAgentAvatar({
          req: {},
          agentId: 'agent-a1',
          previous: { filepath: previousPath, source },
          next: { filepath: nextPath, source },
          userId,
          updateAgent: async () => {
            throw new Error('db write failed');
          },
          getAgent: async () => ({ avatar: { filepath: previousPath, source } }),
          getDeleter: () => deleteFile,
        }),
      ).rejects.toThrow('db write failed');

      expect(deleteFile).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filepath: nextPath, user: userId }),
      );
      expect(deleteFile).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filepath: previousPath }),
      );
    },
  );

  it('removes only new uploads for this agent once across versions', async () => {
    const removed: string[] = [];
    const picture = (name: string) => ({
      avatar: { source: 'local', filepath: `/images/editor/${name}` },
    });
    const name = avatarFileName('spring', 'png');
    expect(name).toMatch(/^agent-spring-avatar-\d{22}\.png$/);
    const current = picture(name);
    await cleanup(removed)([
      {
        id: 'spring',
        ...current,
        versions: [
          current,
          picture('agent-spring-avatar-1700000000000.png'),
          picture(avatarFileName('winter', 'png')),
          picture('avatar-1700000000000.png'),
        ],
      },
    ]);
    expect(removed).toEqual([current.avatar.filepath]);
  });

  it('takes the agent id as written, whatever characters it has', async () => {
    const removed: string[] = [];
    const id = 'agent_v1.2:prod+1@corp';
    const picture = (agent: string) => ({
      avatar: { source: 'local', filepath: `/images/editor/${avatarFileName(agent, 'png')}` },
    });
    const own = picture(id);
    await cleanup(removed)([{ id, ...own, versions: [picture(id.replace('.', 'x'))] }]);
    expect(removed).toEqual([own.avatar.filepath]);
  });

  it.each(['current', 'history'])('keeps an upload saved in %s', async (location) => {
    const deleteFile = jest.fn();
    const previous = { filepath: `/images/${userId}/agent-a1-avatar-1.png`, source: 'local' };
    const next = { filepath: `/images/${userId}/agent-a1-avatar-2.png`, source: 'local' };

    await expect(
      replaceAgentAvatar({
        req: {},
        agentId: 'agent-a1',
        previous,
        next,
        userId,
        updateAgent: async () => {
          throw new Error('socket timeout after commit');
        },
        getAgent: async () =>
          location === 'current'
            ? { avatar: next }
            : { avatar: previous, versions: [{ avatar: next }] },
        getDeleter: () => deleteFile,
      }),
    ).rejects.toThrow('socket timeout after commit');

    expect(deleteFile).not.toHaveBeenCalled();
  });
});
