import fs from 'node:fs';
import path from 'node:path';

const STAGING_PREFIX = 'staged-upload-';

interface StagedFile {
  path?: string;
  destination?: string;
}

interface StagingEngine {
  _handleFile(
    req: unknown,
    file: StagedFile,
    callback: (error?: unknown, info?: object) => void,
  ): void;
  _removeFile(req: unknown, file: StagedFile, callback: (error: Error | null) => void): void;
}

/**
 * Prepares the folder `file` is staged in. Each upload gets its own folder under `root`, so uploads
 * with the same name never share a path, unless `shared` says its name is already unique there.
 */
export function prepareStagingDir(root: string, file: StagedFile, shared = false): string {
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
  }
  if (shared) {
    return root;
  }
  file.destination = fs.mkdtempSync(path.join(root, STAGING_PREFIX));
  return file.destination;
}

/** Removes a folder made by `prepareStagingDir` once it is empty; any other folder is left alone. */
export async function removeStagingDir(dir: string): Promise<void> {
  if (!path.basename(dir).startsWith(STAGING_PREFIX)) {
    return;
  }
  await fs.promises.rmdir(dir).catch(() => undefined);
}

/** Deletes a staged upload and its folder. Rejects when the file itself cannot be deleted. */
export async function removeStagedUpload(filepath: string): Promise<void> {
  try {
    await fs.promises.unlink(filepath);
  } finally {
    await removeStagingDir(path.dirname(filepath));
  }
}

/** Makes a multer disk engine remove the staging folder of an upload it rejects or aborts. */
export function withStagingCleanup<T extends StagingEngine>(engine: T): T {
  const handleFile = engine._handleFile.bind(engine);
  const removeFile = engine._removeFile.bind(engine);

  engine._handleFile = (req, file, callback) =>
    handleFile(req, file, (error, info) => {
      if (!error) {
        callback(error, info);
        return;
      }
      /** Multer keeps what a failed write left behind. A missing path means nothing was written. */
      const cleanup = file.path
        ? removeStagedUpload(file.path).catch(() => undefined)
        : removeStagingDir(file.destination ?? '');
      void cleanup.then(() => callback(error));
    });

  engine._removeFile = (req, file, callback) => {
    const dir = file.path ? path.dirname(file.path) : undefined;
    removeFile(req, file, (error) => {
      if (!dir) {
        callback(error);
        return;
      }
      void removeStagingDir(dir).then(() => callback(error));
    });
  };

  return engine;
}
