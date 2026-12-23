import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { createOwnedBlobFileDeleter, extractFirebaseBlobPath } from './ownedBlobDelete';
import { deleteReplacedAvatar, deleteStoredAvatar } from './replaced';
import { createLocalFileDeleter } from './local';

const userId = 'user-1';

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
