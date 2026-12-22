import { addAbortSignal } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { FileSources } from 'librechat-data-provider';
import type { ReserveArtifactObject, ArtifactStorage, AppConfig } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import type { SaveBufferParams, GetURLParams } from '~/storage/types';
import {
  assertSavedSkillBlobMatchesReservation,
  createSkillBufferWriter,
  reserveSkillBlob,
} from '~/skills/reservation';
import { extractFirebaseBlobPath } from '~/storage/ownedBlobDelete';

/** The part of a request the storage strategies read: whose files, and which settings. */
interface StorageRequest {
  config?: AppConfig;
  user: { id: string; _id: string; tenantId?: string };
}

interface StoredObject {
  filepath: string;
  storageKey?: string;
  storageRegion?: string;
  user: string;
  tenantId?: string;
}

export interface ArtifactStorageStrategy {
  saveBuffer?: (params: SaveBufferParams) => Promise<string>;
  getFileURL?: ((params: GetURLParams) => Promise<string>) | null;
  getDownloadStream?: (req: StorageRequest, filepath: string) => Promise<Readable>;
  deleteFile?: (req: StorageRequest, file: StoredObject) => Promise<unknown>;
}

export interface ArtifactStoreDeps {
  getFileStrategy: (config: AppConfig, options: { isImage: boolean }) => string;
  getStrategyFunctions: (source: string) => ArtifactStorageStrategy;
}

interface ObjectOwner {
  storage: ArtifactStorage;
  tenantId?: string;
}

export interface ArtifactStore {
  /** Stores new content in the `document` file strategy, under the writer's own path. */
  createReserver: (writer: {
    config: AppConfig;
    userId: string;
    tenantId?: string;
  }) => ReserveArtifactObject;
  read: (object: ObjectOwner, config?: AppConfig, signal?: AbortSignal) => Promise<Buffer>;
  /** Succeeds when the object is already gone. */
  remove: (object: ObjectOwner, config?: AppConfig) => Promise<void>;
}

/** Content too large for the database, kept in whichever file storage is configured. */
export function createArtifactStore(deps: ArtifactStoreDeps): ArtifactStore {
  const save = createSkillBufferWriter(deps);

  const requestOf = ({ storage, tenantId }: ObjectOwner, config?: AppConfig): StorageRequest => ({
    config,
    user: { id: storage.userId, _id: storage.userId, tenantId },
  });

  function createReserver({
    config,
    userId,
    tenantId,
  }: Parameters<ArtifactStore['createReserver']>[0]): ReserveArtifactObject {
    const source = deps.getFileStrategy(config, { isImage: false });
    const { getFileURL } = deps.getStrategyFunctions(source);
    return async (fileName) => {
      const reservation = await reserveSkillBlob({
        source,
        userId,
        fileName,
        tenantId,
        getFileURL,
      });
      const { filepath, storageKey, storageRegion } = reservation;
      return {
        storage: {
          source,
          userId,
          filepath,
          ...(storageKey && { storageKey }),
          ...(storageRegion && { storageRegion }),
        },
        write: async (content) => {
          const bytes = typeof content === 'string' ? Buffer.from(content) : content;
          const saved = await save({ reservation, buffer: bytes });
          assertSavedSkillBlobMatchesReservation(reservation, saved.filepath);
        },
      };
    };
  }

  /** Firebase issues an address only once an object exists, so what was recorded just names it. */
  async function readablePath({ source, filepath, userId }: ArtifactStorage): Promise<string> {
    if (source !== FileSources.firebase) {
      return filepath;
    }
    const key = extractFirebaseBlobPath(filepath);
    const split = key.lastIndexOf('/');
    const url = await deps.getStrategyFunctions(source).getFileURL?.({
      userId,
      basePath: key.slice(0, split),
      fileName: key.slice(split + 1),
    });
    if (!url) {
      throw new Error('[exhibit] Stored content has no address');
    }
    return url;
  }

  async function read(
    object: ObjectOwner,
    config?: AppConfig,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    const { source } = object.storage;
    const { getDownloadStream } = deps.getStrategyFunctions(source);
    if (!getDownloadStream) {
      throw new Error(`[exhibit] Storage "${source}" cannot be read`);
    }
    const filepath = await readablePath(object.storage);
    signal?.throwIfAborted();
    const stream = await getDownloadStream(requestOf(object, config), filepath);
    return buffer(signal ? addAbortSignal(signal, stream) : stream);
  }

  async function remove(object: ObjectOwner, config?: AppConfig): Promise<void> {
    const { storage, tenantId } = object;
    const { source, filepath, storageKey, storageRegion, userId } = storage;
    const { deleteFile } = deps.getStrategyFunctions(source);
    if (!deleteFile) {
      throw new Error(`[exhibit] Storage "${source}" cannot delete`);
    }
    await deleteFile(requestOf(object, config), {
      filepath,
      storageKey,
      storageRegion,
      user: userId,
      tenantId,
    });
  }

  return { createReserver, read, remove };
}
