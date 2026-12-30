import sharp from 'sharp';
import { Readable } from 'node:stream';
import type { AgentPictureStorage } from '~/storage/replaced';
import { createAgentPictures } from '~/storage/replaced';
import { persistAgentWithCopiedAvatar } from './upload';

const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>',
);
const req = { user: { id: 'owner' }, config: { fileConfig: { avatarSizeLimit: 0.00001 } } };
const source = {
  avatar: { source: 'local', filepath: '/images/editor/agent-original-avatar-1.svg' },
  sourceAgentId: 'original',
  agentId: 'copy',
};

function storage(read: () => Promise<Readable>) {
  const uploads: Buffer[] = [];
  const deleteFile = jest.fn();
  const deps = {
    getFileStrategy: () => 'local',
    getStrategyFunctions: () => ({
      getDownloadStream: read,
      processAvatar: async ({ buffer }: { buffer: Buffer }) => {
        uploads.push(buffer);
        return '/images/owner/agent-copy-avatar-2.png';
      },
      deleteFile,
    }),
    getAgent: async () => null,
    getLogStores: () => ({ delete: async () => true }),
    pictures: createAgentPictures({} as AgentPictureStorage),
    resizeAvatar: ({ input }: { input: Buffer }) => sharp(input).png().toBuffer(),
  };
  return { uploads, deleteFile, deps };
}

const copy = (deps: ReturnType<typeof storage>['deps']) =>
  persistAgentWithCopiedAvatar(req as never, source, deps as never, async (avatar) => avatar);

describe('persistAgentWithCopiedAvatar', () => {
  it('re-makes the picture like an upload and omits only one that is gone or refused', async () => {
    const readable = storage(async () => Readable.from([svg]));
    await expect(copy(readable.deps)).resolves.toMatchObject({ source: 'local' });
    expect((await sharp(readable.uploads[0]).metadata()).format).toBe('png');

    const failing = (fields: object) =>
      storage(async () => {
        throw Object.assign(new Error('read failed'), fields);
      }).deps;
    for (const fields of [
      { name: 'NotFound', $metadata: { httpStatusCode: 404 } },
      { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } },
      { response: { status: 403 } },
    ]) {
      await expect(copy(failing(fields))).resolves.toBeNull();
    }
    for (const fields of [{ $metadata: { httpStatusCode: 503 } }, { code: 'ETIMEDOUT' }]) {
      await expect(copy(failing(fields))).rejects.toThrow('read failed');
    }
  });

  it('removes the copied upload when the new agent cannot be saved', async () => {
    const { deps, deleteFile } = storage(async () => Readable.from([svg]));

    await expect(
      persistAgentWithCopiedAvatar(req as never, source, deps as never, async () => {
        throw new Error('write failed');
      }),
    ).rejects.toThrow('write failed');
    expect(deleteFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filepath: '/images/owner/agent-copy-avatar-2.png' }),
    );
  });
});
