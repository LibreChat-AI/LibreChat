import fs from 'fs';
import os from 'os';
import path from 'path';
import { AsyncResource } from 'async_hooks';
import type { AppConfig, PluginVersionEntry, PluginRecord } from '@librechat/data-schemas';
import type { ArtifactStore } from '~/exhibit/store';
import { createConcurrencyLimiter } from '~/utils/promise';
import { openArchive, unpackPackage } from './package';
import { pluginLimits } from './limits';

/** A stored version, with what its plugin says about it. */
export type StoredPackage = PluginVersionEntry &
  Pick<PluginRecord, 'owner' | 'name' | 'displayName'>;

export interface PackageContent<T> {
  value: T;
  sizes: ReadonlyMap<string, number>;
}

export interface PackageCacheDeps<T> {
  store: Pick<ArtifactStore, 'read'>;
  loadConfig: () => Promise<AppConfig | undefined>;
  /**
   * Reads what is needed from the unpacked files, which stay where they are. `sizes` names those
   * that may be opened later, by path.
   */
  read: (root: string, stored: StoredPackage) => Promise<PackageContent<T>>;
}

export interface PackageCache<T> {
  get: (stored: StoredPackage) => Promise<T>;
  /** Opens an unpacked file. Its package is unpacked again if the file is gone or cut off. */
  open: (filepath: string) => Promise<NodeJS.ReadableStream>;
}

export const hasCode = (error: unknown, code: string | number): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

/** A file that was listed can be opened for this long after its package was dropped. */
const GRACE_MS = 10 * 60_000;
/** A package that no run used for this long is dropped. */
const IDLE_MS = 24 * 60 * 60_000;
const SWEEP_MS = 60 * 60_000;

interface Unpacked<T> {
  root: string;
  value: T;
}

interface Entry<T> {
  size: number;
  usedAt: number;
  loading: Promise<Unpacked<T>>;
  root?: string;
  /** Deletes the files of a dropped one. */
  ending?: NodeJS.Timeout;
}

const sizeOf = (entries: Iterable<Entry<unknown>>): number =>
  [...entries].reduce((sum, { size }) => sum + size, 0);

/**
 * Unpacks stored packages into a folder that only this process uses, each version once. The files
 * are only ever read. A version never changes, so nothing here goes stale.
 */
export function createPackageCache<T>({
  store,
  loadConfig,
  read: describe,
}: PackageCacheDeps<T>): PackageCache<T> {
  /** In the order of their last use. */
  const entries = new Map<string, Entry<T>>();
  /** Dropped ones whose files are still there, for whoever asks for them again. */
  const retired = new Map<string, Entry<T>>();
  /** By folder, for as long as the folder is there. */
  const folders = new Map<string, { stored: StoredPackage; sizes: ReadonlyMap<string, number> }>();
  let base: string | undefined;
  let limit = 0;
  const limitReads = createConcurrencyLimiter(1);

  const remove = (root: string): Promise<void> =>
    fs.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);

  function discard(root: string): Promise<void> {
    folders.delete(root);
    return remove(root);
  }

  function retire(key: string, entry: Entry<T>, root: string): void {
    entries.delete(key);
    retired.set(key, entry);
    entry.ending = setTimeout(() => {
      if (retired.get(key) === entry) {
        retired.delete(key);
      }
      void discard(root);
    }, GRACE_MS).unref();
  }

  /** The dropped ones may take as much again as those in use. Beyond that they go at once. */
  function trimRetired(): void {
    let total = sizeOf(retired.values());
    for (const [key, { root, size }] of retired) {
      if (total <= limit) {
        return;
      }
      retired.delete(key);
      total -= size;
      if (root !== undefined) {
        void remove(root);
      }
    }
  }

  function trim(): void {
    let total = sizeOf(entries.values());
    const oldest = Date.now() - IDLE_MS;
    for (const [key, entry] of entries) {
      const isOver = total > limit && entries.size > 1;
      if (entry.root !== undefined && (isOver || entry.usedAt < oldest)) {
        retire(key, entry, entry.root);
        total -= entry.size;
      }
    }
    trimRetired();
  }

  function getBase(): string {
    if (base === undefined) {
      const created = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-plugins-')));
      process.once('exit', () => fs.rmSync(created, { recursive: true, force: true }));
      setInterval(trim, SWEEP_MS).unref();
      base = created;
    }
    /** A clean-up of the temporary folder may have taken it. */
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    return base;
  }

  /** Each archive is held in memory while it is unpacked, so only a few are at the same time. */
  async function read(stored: StoredPackage): Promise<Unpacked<T>> {
    const config = await loadConfig();
    const { cacheBytes, maxReadsAtOnce } = pluginLimits(config);
    limit = cacheBytes;
    limitReads.setConcurrency(maxReadsAtOnce);
    /** Bound to its own request: it is started by whichever one ended before it. */
    return limitReads(AsyncResource.bind(() => unpack(stored, config)));
  }

  /** Nobody knows the new folder before its files are complete and checked. */
  async function unpack(stored: StoredPackage, config?: AppConfig): Promise<Unpacked<T>> {
    const archive = await store.read(stored, config);
    const { files } = await openArchive(archive, { maxFiles: stored.fileCount });
    const root = await fs.promises.mkdtemp(path.join(getBase(), `${stored.pluginId}-`));
    try {
      const { checksum } = await unpackPackage(files, root, { maxUnpackedBytes: stored.size });
      if (checksum !== stored.checksum) {
        throw new Error('[plugins] A stored package is not the one that was added');
      }
      const { value, sizes } = await describe(root, stored);
      folders.set(root, { stored, sizes });
      return { root, value };
    } catch (error) {
      await discard(root);
      throw error;
    }
  }

  const keyOf = ({ pluginId, number }: StoredPackage): string => `${pluginId}:${number}`;

  function load(stored: StoredPackage): Promise<Unpacked<T>> {
    const key = keyOf(stored);
    const known = entries.get(key) ?? retired.get(key);
    if (known) {
      known.usedAt = Date.now();
      entries.delete(key);
      entries.set(key, known);
      if (retired.delete(key)) {
        clearTimeout(known.ending);
        trim();
      }
      return known.loading;
    }
    const entry: Entry<T> = { size: stored.size, usedAt: Date.now(), loading: read(stored) };
    entries.set(key, entry);
    entry.loading.then(
      ({ root }) => {
        entry.root = root;
        trim();
      },
      () => entries.delete(key),
    );
    return entry.loading;
  }

  async function openWhole(filepath: string, size: number): Promise<fs.ReadStream | null> {
    try {
      const handle = await fs.promises.open(filepath, 'r');
      if ((await handle.stat()).size === size) {
        return handle.createReadStream();
      }
      await handle.close();
      return null;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return null;
      }
      throw error;
    }
  }

  return {
    get: async (stored) => (await load(stored)).value,
    async open(filepath) {
      const [root] = [...folders.keys()].filter((key) => filepath.startsWith(key + path.sep));
      const folder = folders.get(root);
      const size = folder?.sizes.get(filepath);
      if (!folder || size === undefined) {
        throw new Error('[plugins] This is not the file of a plugin');
      }
      const found = await openWhole(filepath, size);
      if (found) {
        return found;
      }
      const { stored } = folder;
      const rest = filepath.slice(root.length);
      const current = await load(stored);
      const other = current.root === root ? null : await openWhole(current.root + rest, size);
      if (other) {
        return other;
      }
      const key = keyOf(stored);
      const entry = entries.get(key);
      if (entry?.root === current.root) {
        entries.delete(key);
        setTimeout(() => void discard(current.root), GRACE_MS).unref();
      }
      const again = await openWhole((await load(stored)).root + rest, size);
      if (!again) {
        throw new Error('[plugins] A file of a plugin is missing');
      }
      return again;
    },
  };
}
