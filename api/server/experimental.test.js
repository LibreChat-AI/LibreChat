const jwt = require('jsonwebtoken');
const request = require('supertest');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');

const secret = 'clustered-image-test-secret';
const owner = new ObjectId();
const image = `/images/${owner}/private.png`;
const bytes = Buffer.from('protected image fixture');

// Run the real worker in a disposable process, without the primary or a client build.
const workerScript = `
  require('node:cluster').isMaster = false;
  const [root, entry, config] = process.argv.slice(1);
  const paths = require(config);
  const { join } = require('node:path');
  paths.dist = join(root, 'dist');
  paths.imageOutput = join(root, 'images');
  const app = require(entry);
  const listen = app.listen;
  app.listen = function (...args) {
    const server = listen.apply(this, args);
    server.once('listening', () => process.send(server.address().port));
    return server;
  };
`;

describe('clustered worker', () => {
  let root;
  let mongo;
  let worker;
  let exit;
  let port;
  let early;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'clustered-image-'));
    await Promise.all([
      mkdir(join(root, 'dist')),
      mkdir(join(root, 'images', owner.toString()), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        join(root, 'dist', 'index.html'),
        '<html lang="en-US"><head></head><body></body></html>',
      ),
      writeFile(join(root, 'images', owner.toString(), 'private.png'), bytes),
      writeFile(join(root, 'librechat.yaml'), 'version: 1.3.19\nsecureImageLinks: true\n'),
    ]);
    mongo = await MongoMemoryServer.create({
      instance: { args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
    });
    const uri = mongo.getUri('clustered-images');
    const client = await MongoClient.connect(uri);
    try {
      await client.db().collection('users').insertOne({
        _id: owner,
        email: 'image-owner@example.test',
        role: 'USER',
        provider: 'local',
      });
    } finally {
      await client.close();
    }
    worker = spawn(
      process.execPath,
      [
        '-e',
        workerScript,
        root,
        require.resolve('./experimental'),
        require.resolve('~/config/paths'),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          MONGO_URI: uri,
          CONFIG_PATH: join(root, 'librechat.yaml'),
          JWT_SECRET: secret,
          HOST: '127.0.0.1',
          PORT: '0',
          DOMAIN_CLIENT: 'http://127.0.0.1',
          ALLOW_SOCIAL_LOGIN: 'false',
          ENFORCE_TWO_FACTOR_AUTHENTICATION: 'false',
          USE_REDIS: 'false',
          MEILI_NO_SYNC: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let output = '';
    for (const stream of [worker.stdout, worker.stderr]) {
      stream.on('data', (chunk) => {
        output = (output + chunk).slice(-4000);
      });
    }
    exit = once(worker, 'exit');
    [port] = await Promise.race([
      once(worker, 'message'),
      exit.then(([code]) => {
        throw new Error(`Clustered worker exited with ${code}:\n${output}`);
      }),
    ]);
    early = await Promise.all(
      ['/livez', '/readyz'].map((path) => request(`http://127.0.0.1:${port}`).get(path)),
    );
  });

  afterAll(async () => {
    worker?.kill('SIGKILL');
    await exit;
    await mongo?.stop();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is alive as soon as it listens, before it is ready', () => {
    expect(early.map(({ status, text }) => [status, text])).toEqual([
      [200, 'OK'],
      [503, expect.any(String)],
    ]);
  });

  it('serves a protected image to its bearer owner without cookies', async () => {
    const token = jwt.sign({ id: owner.toString() }, secret);
    const response = await request(`http://127.0.0.1:${port}`)
      .get(image)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body).toEqual(bytes);
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it('refuses an anonymous request for the same image', async () => {
    const response = await request(`http://127.0.0.1:${port}`).get(image);
    expect(response.status).toBe(401);
  });
});
