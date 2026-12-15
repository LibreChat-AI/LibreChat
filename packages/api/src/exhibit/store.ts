import { text } from 'node:stream/consumers';
import type { ReserveArtifactObject, ArtifactStorage, AppConfig } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import type { SaveBufferParams, GetURLParams } from '~/storage/types';
import {
  assertSavedSkillBlobMatchesReservation,
  createSkillBufferWriter,
  reserveSkillBlob,
} from '~/skills/reservation';
import { createConcurrencyLimiter } from '~/utils/promise';

const UPLOAD_CONCURRENCY = 5;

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
  read: (object: ObjectOwner, config?: AppConfig) => Promise<string>;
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
    const limit = createConcurrencyLimiter(UPLOAD_CONCURRENCY);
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
        write: (content) =>
          limit(async () => {
            const saved = await save({ reservation, buffer: Buffer.from(content, 'utf8') });
            assertSavedSkillBlobMatchesReservation(reservation, saved.filepath);
          }),
      };
    };
  }

  async function read(object: ObjectOwner, config?: AppConfig): Promise<string> {
    const { source, filepath } = object.storage;
    const { getDownloadStream } = deps.getStrategyFunctions(source);
    if (!getDownloadStream) {
      throw new Error(`[exhibit] Storage "${source}" cannot be read`);
    }
    return text(await getDownloadStream(requestOf(object, config), filepath));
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
