import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import memory from 'mongodb-memory-server';
import mongo from './setup/mongo.js';

const { MongoMemoryReplSet, MongoMemoryServer } = memory;
const { PREFIX, LEFTOVER_MS, createFolder, stopMongo, sweep } = mongo;

let root;
let gone;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'librechat-sweep-test-'));
  const child = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
  await once(child, 'exit');
  gone = child.pid;
});

after(() => rm(root, { recursive: true, force: true }));

/** A folder as a database leaves it; `age` is how long ago anything in it changed. */
async function leave(name, { pid, age }) {
  const folder = path.join(root, name);
  await mkdir(path.join(folder, 'diagnostic.data'), { recursive: true });
  const lock = path.join(folder, 'mongod.lock');
  await writeFile(lock, pid == null ? '' : `${pid}\n`);
  const at = new Date(Date.now() - age);
  for (const entry of [lock, path.join(folder, 'diagnostic.data'), folder]) {
    await utimes(entry, at, at);
  }
  return folder;
}

test('removes only our own old folders whose database is gone', async () => {
  const old = { pid: gone, age: LEFTOVER_MS + 60_000 };
  const killed = await leave(`${PREFIX}killed`, old);
  const closed = await leave(`${PREFIX}closed`, { ...old, pid: undefined });
  const kept = {
    'one that still runs': await leave(`${PREFIX}runs`, { ...old, pid: process.pid }),
    'one used within the hour': await leave(`${PREFIX}recent`, { ...old, age: LEFTOVER_MS / 2 }),
    "another project's": await leave('mongo-mem-other', old),
  };
  const busy = await leave(`${PREFIX}busy`, old);
  await utimes(path.join(busy, 'diagnostic.data'), new Date(), new Date());
  kept['one whose database still writes'] = busy;

  await sweep(root);

  assert.equal(existsSync(killed), false, 'a killed database left its folder');
  assert.equal(existsSync(closed), false, 'a closed database left its folder');
  for (const [which, folder] of Object.entries(kept)) assert.ok(existsSync(folder), which);
});

test('a database runs in a folder of ours, names its process there and takes it along', async () => {
  const dbPath = await createFolder();
  const server = await MongoMemoryServer.create({ instance: { dbPath, ip: '127.0.0.1' } });
  try {
    assert.ok(path.basename(dbPath).startsWith(PREFIX));
    const { pid } = server.instanceInfo.instance.mongodProcess;
    assert.equal(Number.parseInt(await readFile(path.join(dbPath, 'mongod.lock'), 'utf8')), pid);
  } finally {
    await stopMongo(server);
  }
  assert.equal(existsSync(dbPath), false);
});

test('a replica set takes its folder along too', async () => {
  const dbPath = await createFolder();
  const server = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: '127.0.0.1' },
    instanceOpts: [{ dbPath }],
  });
  assert.ok(existsSync(path.join(dbPath, 'mongod.lock')));
  await stopMongo(server);
  assert.equal(existsSync(dbPath), false);
});
