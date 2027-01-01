import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const script = fileURLToPath(new URL('./setup/fake-editor-server.js', import.meta.url));
const manifest = require.resolve('monaco-editor/package.json');
const { version } = require(manifest);
const body = gzipSync('export default 1;');

const directory = mkdtempSync(path.join(os.tmpdir(), 'editor-server-'));
const key = path.join(directory, 'host.key');
const cert = path.join(directory, 'host.crt');
const asked = [];
let upstream;
let child;
let port;
let log = '';

/** Stands in for the real `cdn.jsdelivr.net`. */
function answer(req, res) {
  asked.push({ url: req.url, host: req.headers.host });
  if (req.url === '/npm/broken') {
    req.socket.destroy();
    return;
  }
  res.writeHead(req.url.startsWith('/npm/react@') ? 200 : 404, {
    'content-type': 'application/javascript; charset=utf-8',
    'content-encoding': 'gzip',
    'access-control-allow-origin': '*',
    'cross-origin-resource-policy': 'cross-origin',
    'alt-svc': 'h3=":443"',
    'strict-transport-security': 'max-age=31536000',
  });
  res.end(body);
}

async function get(url) {
  const request = https.get({ host: '127.0.0.1', port, path: url, rejectUnauthorized: false });
  const [response] = await once(request, 'response');
  const chunks = await response.toArray();
  return {
    status: response.statusCode,
    headers: response.headers,
    body: Buffer.concat(chunks),
  };
}

/** The log comes through another pipe than the answer, so it may be a moment later. */
async function logged(pattern) {
  for (let tries = 0; tries < 100 && !pattern.test(log); tries += 1) {
    await setTimeout(20);
  }
  assert.match(log, pattern);
}

before(async () => {
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${key} -out ${cert}`.split(
      ' ',
    ),
    { stdio: 'ignore' },
  );
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  upstream = https.createServer(tls, answer).listen(0, 'localhost');
  await once(upstream, 'listening');
  const free = https.createServer(tls).listen(0, '127.0.0.1');
  await once(free, 'listening');
  port = free.address().port;
  free.close();
  child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      E2E_EDITOR_PORT: String(port),
      E2E_EDITOR_UPSTREAM: `https://localhost:${upstream.address().port}`,
      E2E_GIT_HOST_KEY: key,
      E2E_GIT_HOST_CERT: cert,
      NODE_EXTRA_CA_CERTS: cert,
    },
  });
  child.stderr.on('data', (chunk) => (log += chunk));
  await once(child.stdout, 'data');
});

after(() => {
  child?.kill();
  upstream?.close();
  rmSync(directory, { recursive: true, force: true });
});

test('the editor comes from node_modules, and no other version of it does', async () => {
  const file = 'min/vs/loader.js';
  const served = await get(`/npm/monaco-editor@${version}/${file}`);
  assert.equal(served.status, 200);
  assert.deepEqual(served.body, readFileSync(path.join(path.dirname(manifest), file)));

  for (const [url, reason] of [
    [`/npm/monaco-editor@0.0.1/${file}`, `${version} is installed, not 0.0.1`],
    [`/npm/monaco-editor/${file}`, `${version} is installed, not latest`],
    [`/npm/monaco-editor@${version}/min/none.js`, 'has no such file'],
  ]) {
    const refused = await get(url);
    assert.equal(refused.status, 404);
    assert.ok(refused.body.toString().includes(reason), refused.body.toString());
    await logged(new RegExp(`https://cdn\\.jsdelivr\\.net${url} refused`));
  }
  assert.deepEqual(asked, []);
});

test('everything else is the real host’s answer', async () => {
  const url = '/npm/react@18.3.1/index.js?module';
  const passed = await get(url);
  assert.deepEqual(asked.splice(0), [{ url, host: `localhost:${upstream.address().port}` }]);
  assert.equal(passed.status, 200);
  assert.deepEqual(passed.body, body);
  assert.equal(passed.headers['content-type'], 'application/javascript; charset=utf-8');
  assert.equal(passed.headers['content-encoding'], 'gzip');
  assert.equal(passed.headers['access-control-allow-origin'], '*');
  assert.equal(passed.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.equal(passed.headers['alt-svc'], undefined);
  assert.equal(passed.headers['strict-transport-security'], undefined);

  assert.equal((await get('/npm/unknown')).status, 404);
});

test('a real host that does not answer is a 502 with one line in the log', async () => {
  log = '';
  const failed = await get('/npm/broken');
  assert.equal(failed.status, 502);
  assert.equal(failed.headers['access-control-allow-origin'], '*');
  await logged(/^\[fake-editor\] https:\/\/cdn\.jsdelivr\.net\/npm\/broken got no answer: .+\n$/);
});
