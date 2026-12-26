const os = require('os');
const path = require('path');
const fs = require('fs/promises');

/** Ours alone: `mongodb-memory-server` names its folders alike in every project. */
const PREFIX = 'librechat-e2e-mongo-';
const LEFTOVER_MS = 60 * 60 * 1000;

let sweeping;

/** Whether the process that a database folder names in its lock file still runs. */
async function inUse(folder) {
  let lock;
  try {
    lock = await fs.readFile(path.join(folder, 'mongod.lock'), 'utf8');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  const pid = Number.parseInt(lock, 10);
  if (!(pid > 0)) return false;
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/** A running `mongod` touches `diagnostic.data` every few seconds. */
async function lastUsed(folder) {
  const stats = await Promise.all(
    ['.', 'mongod.lock', 'diagnostic.data'].map((name) =>
      fs.stat(path.join(folder, name)).catch(() => undefined),
    ),
  );
  return Math.max(...stats.map((stat) => stat?.mtimeMs ?? 0));
}

/**
 * Removes the database folders of earlier runs. Playwright kills its web server at the end of a
 * run, so that server never gets to remove its own, about 200 MB each.
 */
async function sweep(root = os.tmpdir()) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(PREFIX)) continue;
    const folder = path.join(root, entry.name);
    try {
      if (Date.now() - (await lastUsed(folder)) < LEFTOVER_MS || (await inUse(folder))) continue;
      await fs.rm(folder, { recursive: true, force: true });
    } catch (error) {
      console.warn(`[e2e] Could not remove ${folder}: ${error.message}`);
    }
  }
}

/** Creates the folder of one memory MongoDB. The first call also clears leftovers, unawaited. */
async function createFolder() {
  sweeping ??= sweep().catch((error) =>
    console.warn(`[e2e] Could not look for old database folders: ${error.message}`),
  );
  return await fs.mkdtemp(path.join(os.tmpdir(), PREFIX));
}

/** Stops a memory MongoDB and removes its folder, which a plain `stop()` keeps. */
function stopMongo(server) {
  return server.stop({ doCleanup: true, force: true });
}

module.exports = { PREFIX, LEFTOVER_MS, sweep, createFolder, stopMongo };
