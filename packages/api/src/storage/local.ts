import path from 'path';
import crypto from 'node:crypto';
import { EModelEndpoint } from 'librechat-data-provider';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, access, copyFile, rename, stat, unlink, writeFile } from 'fs/promises';
import type { TFileConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { stripCacheBust, toLocalUrlPath, fromLocalUrlPath } from './path';

export interface LocalStoragePaths {
  publicPath: string;
  uploads: string;
  imageOutput?: string;
}

/** `/images` is served from `imageOutput`, which defaults to `publicPath/images`. */
function getImageDir(paths: LocalStoragePaths): string {
  return paths.imageOutput ?? path.join(paths.publicPath, 'images');
}

/** The directory a user's files under the public `basePath` are written to. */
export function getPublicDir(paths: LocalStoragePaths, basePath: string, userId: string): string {
  return basePath === 'images'
    ? path.join(getImageDir(paths), userId)
    : path.join(paths.publicPath, basePath, userId);
}

/** The part of an `/images/...` URL path below the image directory. Legacy records may use `\`. */
function getImageRelative(urlPath: string): string | undefined {
  const sep = urlPath.startsWith('/images/') && !urlPath.includes('\\') ? '/' : path.sep;
  const [base, subfolder] = urlPath.split(sep, 2);
  return !base && subfolder === 'images' ? urlPath.slice('/images/'.length) : undefined;
}

/** Resolves a recorded public URL path, such as `/images/<user>/<file>`, to the file on disk. */
export function resolvePublicFile(paths: LocalStoragePaths, urlPath: string): Promise<string> {
  const image = getImageRelative(urlPath);
  return image !== undefined
    ? resolveLocalFile(getImageDir(paths), image)
    : resolveLocalFile(paths.publicPath, urlPath);
}

/**
 * Images saved before #21426 on an install whose `imageOutput` is not `publicPath/images` still sit
 * under `publicPath/images`. Returns that copy of `urlPath` when it exists, inside `<owner>` when an
 * owner is given.
 *
 * @deprecated TODO: remove this fallback and its callers in a later release, once such images have
 * aged out.
 */
async function findLegacyImage(
  paths: LocalStoragePaths,
  urlPath: string,
  ownerId?: string,
): Promise<string | undefined> {
  const image = getImageRelative(urlPath);
  const legacyDir = path.join(paths.publicPath, 'images');
  if (image === undefined || path.resolve(legacyDir) === path.resolve(getImageDir(paths))) return;
  const legacy = await resolveLocalFile(legacyDir, image);
  const root = ownerId ? path.join(legacyDir, ownerId) : legacyDir;
  return isStrictlyWithin(root, legacy) && (await isFilePresent(legacy)) ? legacy : undefined;
}

/**
 * Like `resolvePublicFile`, for reading only: a missing image is also looked up where it was saved
 * before #21426.
 *
 * @deprecated TODO: switch callers back to `resolvePublicFile` when `findLegacyImage` goes.
 */
export async function resolvePublicFileForRead(
  paths: LocalStoragePaths,
  urlPath: string,
): Promise<string> {
  const filePath = await resolvePublicFile(paths, urlPath);
  if (getImageRelative(urlPath) === undefined || (await exists(filePath))) return filePath;
  return (await findLegacyImage(paths, urlPath)) ?? filePath;
}

function getSubfolderDir(paths: LocalStoragePaths, urlPath: string, subfolder: string): string {
  return getImageRelative(urlPath) !== undefined
    ? getImageDir(paths)
    : path.join(paths.publicPath, subfolder);
}

interface LocalFile {
  file_id: string;
  filepath: string;
  user?: { toString(): string };
}

interface LocalDeleteRequest {
  user: { id: string };
  config: { paths: LocalStoragePaths; fileConfig?: TFileConfig; timeouts?: AppConfig['timeouts'] };
}

interface LocalFileDeleteDependencies {
  hasOtherImageReference?: (userId: string, path: string, fileId: string) => Promise<boolean>;
  deleteRagFile: (args: {
    userId: string;
    file: LocalFile;
    fileConfig?: TFileConfig;
    timeouts?: AppConfig['timeouts'];
  }) => Promise<unknown>;
  logger: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

/** Deletes only within the request owner's namespace, and reports storage failures to callers. */
export function createLocalFileDeleter({
  deleteRagFile,
  hasOtherImageReference,
  logger,
}: LocalFileDeleteDependencies) {
  const unlinkStoredFile = async (filepath: string) => {
    try {
      await unlink(filepath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.warn('Local file was already missing during delete:', error);
        return;
      }
      logger.error('Error deleting file:', error);
      throw error;
    }
  };

  return async (req: LocalDeleteRequest, file: LocalFile): Promise<void> => {
    const { uploads } = req.config.paths;
    const ownerId = req.user.id;
    const ragParams = {
      userId: ownerId,
      file,
      ...(req.config.fileConfig ? { fileConfig: req.config.fileConfig } : {}),
      ...(req.config.timeouts ? { timeouts: req.config.timeouts } : {}),
    };
    if (!ownerId) throw new Error('Invalid file owner');
    const cleanFilepath = stripCacheBust(file.filepath);
    const uploadPrefix = `/uploads/${ownerId}/`;

    if (cleanFilepath.startsWith(uploadPrefix)) {
      const userUploadDir = path.join(uploads, ownerId);
      const filePath = await resolveLocalFile(
        userUploadDir,
        cleanFilepath.slice(uploadPrefix.length),
      );
      if (!isStrictlyWithin(userUploadDir, filePath)) {
        throw new Error(`Invalid file path: ${cleanFilepath}`);
      }
      if ((await deleteRagFile(ragParams)) === false) {
        throw new Error('Vector deletion was not confirmed');
      }
      await unlinkStoredFile(filePath);
      return;
    }

    // Image URLs use forward slashes. Keep native parsing for legacy records.
    const separator =
      cleanFilepath.startsWith('/images/') && !cleanFilepath.includes('\\') ? '/' : path.sep;
    const [base, subfolder] = cleanFilepath.split(separator, 2);
    if (!subfolder && base === EModelEndpoint.agents) {
      if ((await deleteRagFile(ragParams)) === false) {
        throw new Error('Vector deletion was not confirmed');
      }
      logger.warn(`Agent File ${file.file_id} is missing filepath, may have been deleted already`);
      return;
    }
    if (!subfolder) {
      throw new Error('Invalid file path');
    }
    const dir = getSubfolderDir(req.config.paths, cleanFilepath, subfolder);
    const filePath = await resolvePublicFile(req.config.paths, cleanFilepath);
    if (!isStrictlyWithin(path.join(dir, ownerId), filePath)) {
      throw new Error('Invalid file path');
    }
    if ((await deleteRagFile(ragParams)) === false) {
      throw new Error('Vector deletion was not confirmed');
    }
    if (
      cleanFilepath.startsWith(`/images/${ownerId}/`) &&
      (await hasOtherImageReference?.(ownerId, cleanFilepath, file.file_id))
    ) {
      return;
    }
    const legacy = await findLegacyImage(req.config.paths, cleanFilepath, ownerId);
    if (legacy) await unlinkStoredFile(legacy);
    if (!legacy || (await isFilePresent(filePath))) await unlinkStoredFile(filePath);
  };
}

function isStrictlyWithin(directory: string, filePath: string): boolean {
  const rel = path.relative(path.resolve(directory), path.resolve(filePath));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(`..${path.sep}`);
}

/** Whether the owner's local file exists on disk as a regular file inside its allowed root. */
export async function hasLocalFile(
  req: { user?: { id?: string }; config?: { paths?: LocalStoragePaths } },
  file: { filepath?: string },
): Promise<boolean> {
  const ownerId = req.user?.id;
  const paths = req.config?.paths;
  if (!ownerId || !file.filepath) return false;
  if (!paths) {
    throw new Error('[hasLocalFile] Local storage paths are not configured');
  }
  const clean = stripCacheBust(file.filepath);
  const prefix = `/uploads/${ownerId}/`;
  let root: string;
  let filePath: string;
  if (clean.startsWith(prefix)) {
    root = path.join(paths.uploads, ownerId);
    filePath = await resolveLocalFile(root, clean.slice(prefix.length));
  } else {
    const sep = clean.startsWith('/images/') && !clean.includes('\\') ? '/' : path.sep;
    const [, subfolder] = clean.split(sep, 2);
    if (!subfolder) return false;
    root = path.join(getSubfolderDir(paths, clean, subfolder), ownerId);
    filePath = await resolvePublicFile(paths, clean);
  }
  if (!isStrictlyWithin(root, filePath)) return false;
  if (await isFilePresent(filePath)) return true;
  return (await findLegacyImage(paths, clean, ownerId)) !== undefined;
}

/** Whether a regular file exists. Only a missing path counts as absent, other errors propagate. */
async function isFilePresent(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

const exists = (filePath: string): Promise<boolean> =>
  access(filePath).then(
    () => true,
    () => false,
  );

/**
 * Resolves a recorded URL path to the file it names under `root`. A segment that reads as encoded
 * is decoded, unless only the file named by the text as recorded exists: a record from before names
 * were encoded can hold a literal `%23`, which `toLocalUrlPath` also produces for `#`, and nothing
 * but the disk tells the two apart. When both names exist the decoded one wins: every writer prefixes
 * a unique file id or generates the name, so two names that differ only by an escape never share a
 * directory. Paths outside `root` are returned undecoded and unprobed for the caller's own
 * containment check to reject.
 */
export async function resolveLocalFile(root: string, urlPath: string): Promise<string> {
  const decoded = path.join(root, fromLocalUrlPath(urlPath));
  const recorded = path.join(root, urlPath);
  if (
    decoded === recorded ||
    !isStrictlyWithin(root, decoded) ||
    !isStrictlyWithin(root, recorded) ||
    !(await exists(recorded)) ||
    (await exists(decoded))
  ) {
    return decoded;
  }
  return recorded;
}

const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Together far longer than two writers get in each other's way, which is some 40 ms at most. */
const RENAME_WAITS_MS = [10, 20, 40, 80, 160];

/** Windows refuses to rename onto a file that another writer is replacing at that moment. */
async function renameOnceFree(from: string, to: string): Promise<void> {
  for (const ms of RENAME_WAITS_MS) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!BUSY_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    await sleep(ms);
  }
  return rename(from, to);
}

/**
 * Fills a sibling temp file and renames it into place, so concurrent writers to one path each
 * land whole (last rename wins) and readers never see a partly written file. The temp name is
 * fixed length rather than derived from the target, so a target name near NAME_MAX still fits.
 */
async function replaceAtomically(
  filePath: string,
  fill: (tempPath: string) => Promise<void>,
): Promise<void> {
  const tempPath = path.join(path.dirname(filePath), `.${crypto.randomUUID()}.tmp`);
  try {
    await fill(tempPath);
    await renameOnceFree(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await replaceAtomically(filePath, (tempPath) => writeFile(tempPath, data));
}

/**
 * Resolves `fileName` directly inside `directory`, rejecting a name that would escape it or nest
 * below it.
 */
function resolveContained(directory: string, fileName: string): string {
  const resolvedDir = path.resolve(directory);
  const resolvedPath = path.resolve(resolvedDir, fileName);
  const rel = path.relative(resolvedDir, resolvedPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(`..${path.sep}`)) {
    throw new Error('Path traversal detected in filename');
  }
  if (path.dirname(resolvedPath) !== resolvedDir) {
    throw new Error('Nested path detected in filename');
  }
  return resolvedPath;
}

/** Creates `directory` if needed and writes `data` to `fileName` inside it atomically. */
export async function writeLocalFile(
  directory: string,
  fileName: string,
  data: Buffer | string,
): Promise<string> {
  const filePath = resolveContained(directory, fileName);
  await mkdir(directory, { recursive: true });
  await writeFileAtomic(filePath, data);
  return path.join(directory, fileName);
}

/** Moves a temp upload into `directory` as `fileName`, creating the directory if needed. */
export async function moveLocalFile(
  sourcePath: string,
  directory: string,
  fileName: string,
): Promise<string> {
  const filePath = resolveContained(directory, fileName);
  await mkdir(directory, { recursive: true });
  await replaceAtomically(filePath, (tempPath) => copyFile(sourcePath, tempPath));
  await unlink(sourcePath);
  return path.join(directory, fileName);
}

/**
 * Saves a buffer under the image directory's `userId` folder (served statically) or `uploads/userId`
 * (downloaded through the API) and returns its percent-encoded URL path. Rejects a `fileName`
 * that resolves outside that directory or below it, or that cannot be encoded, before touching the
 * file system.
 */
export async function saveLocalBuffer({
  paths,
  userId,
  buffer,
  fileName,
  basePath = 'images',
}: {
  paths: LocalStoragePaths;
  userId: string;
  buffer: Buffer;
  fileName: string;
  basePath?: 'images' | 'uploads';
}): Promise<string> {
  const directory =
    basePath === 'images'
      ? path.join(getImageDir(paths), userId)
      : path.join(paths.uploads, userId);
  const urlPath = toLocalUrlPath(basePath, userId, fileName);
  await writeLocalFile(directory, fileName, buffer);
  return urlPath;
}
