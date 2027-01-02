#!/usr/bin/env node

/**
 * Fake code-execution API for mock e2e file-provisioning tests.
 *
 * Stands in for the LibreChat code sandbox that `@librechat/agents` reaches at
 * `LIBRECHAT_CODE_BASEURL`. It implements just enough of the real contract to
 * exercise the unified-upload provisioning paths end to end (real backend + DB)
 * without a live sandbox:
 *
 * - `POST /v1/upload`        — single-file provisioning (`uploadCodeEnvFile`).
 * - `POST /v1/upload/batch`  — batch provisioning (`batchUploadCodeEnvFiles`).
 * - `GET  /v1/files/:sid`    — session liveness (`checkSessionsAlive`).
 * - `POST /v1/exec`          — code execution (`execute_code` tool run).
 *
 * Uploads are grouped into a deterministic `storage_session_id` per `kind:id`,
 * mirroring codeapi's sessionKey bucketing so liveness checks resolve. Every
 * request is recorded and surfaced at `GET /__debug/uploads` so specs can assert
 * a file's bytes actually reached the code env, independent of the DB write.
 */

const http = require('http');
const busboy = require('busboy');
const { randomUUID } = require('crypto');
const { buildArtifact } = require('./fake-artifact-build');
const { keepIdleConnections } = require('./keepalive');

const PORT = parseInt(process.env.E2E_CODE_API_PORT || '8790', 10);
const HOST = '127.0.0.1';

/** @type {Map<string, Array<{ fileId: string; filename: string }>>} */
const sessions = new Map();
/** @type {Array<{ filename: string; kind: string; id: string; storage_session_id: string; fileId: string; apiKey: string; userId: string; bytes: number }>} */
const uploads = [];
/** @type {Array<{ lang: string; codeLength: number; fileCount: number }>} */
const execs = [];
/** The sources of artifacts that were sent to be built, by file id. */
const ARTIFACT_INPUT = 'artifact-input.json';
/** @type {Map<string, Buffer>} */
const artifactInputs = new Map();
/** @type {Map<string, { name: string; content: Buffer }>} */
const generated = new Map();

function sessionIdFor(kind, id) {
  return `sess-${kind || 'user'}-${id || 'anon'}`;
}

function recordUpload({ kind, id, filename, bytes, apiKey, userId }) {
  const storage_session_id = sessionIdFor(kind, id);
  const fileId = `fid-${randomUUID()}`;
  if (!sessions.has(storage_session_id)) {
    sessions.set(storage_session_id, []);
  }
  sessions.get(storage_session_id).push({ fileId, filename });
  uploads.push({ filename, kind, id, storage_session_id, fileId, apiKey, userId, bytes });
  return { storage_session_id, fileId };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const bb = busboy({ headers: req.headers });
    /** @type {Record<string, string>} */
    const fields = {};
    /** @type {Array<{ field: string; filename: string; bytes: number }>} */
    const files = [];
    bb.on('field', (name, value) => {
      fields[name] = value;
    });
    bb.on('file', (name, stream, info) => {
      let bytes = 0;
      const kept = info.filename === ARTIFACT_INPUT ? [] : null;
      stream.on('data', (chunk) => {
        bytes += chunk.length;
        kept?.push(chunk);
      });
      stream.on('end', () => {
        const content = kept ? Buffer.concat(kept) : undefined;
        files.push({ field: name, filename: info.filename, bytes, content });
      });
      stream.on('error', reject);
    });
    bb.on('close', () => resolve({ fields, files }));
    bb.on('error', reject);
    req.pipe(bb);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** File names whose `/v1/upload` or `/v1/upload/batch` reads the whole body and then answers
 *  with an error, set through `POST /__debug/fail-uploads`. */
const failingUploads = new Map();
const failedUploadAttempts = [];

function checkFailingUpload(filenames, path) {
  for (const filename of filenames) {
    const rule = failingUploads.get(filename);
    if (rule == null) {
      continue;
    }
    if (!rule.persistent) {
      failingUploads.delete(filename);
    }
    failedUploadAttempts.push({ filename, status: rule.status, path });
    return rule.status;
  }
  return null;
}

async function handleUpload(req, res) {
  const { fields, files } = await parseMultipart(req);
  if (files.length === 0) {
    sendJson(res, 400, { message: 'error', error: 'no file provided' });
    return;
  }
  const failStatus = checkFailingUpload([files[0].filename], '/v1/upload');
  if (failStatus != null) {
    sendJson(res, failStatus, { error: 'Error uploading files' });
    return;
  }
  const apiKey = req.headers['x-api-key'] || '';
  const userId = req.headers['user-id'] || '';
  const { storage_session_id, fileId } = recordUpload({
    kind: fields.kind,
    id: fields.id,
    filename: files[0].filename,
    bytes: files[0].bytes,
    apiKey,
    userId,
  });
  sendJson(res, 200, {
    message: 'success',
    storage_session_id,
    files: [{ fileId, filename: files[0].filename }],
  });
}

async function handleUploadBatch(req, res) {
  const { fields, files } = await parseMultipart(req);
  if (files.length === 0) {
    sendJson(res, 400, { message: 'error', error: 'no files provided' });
    return;
  }
  const failStatus = checkFailingUpload(
    files.map((file) => file.filename),
    '/v1/upload/batch',
  );
  if (failStatus != null) {
    sendJson(res, failStatus, { error: 'Error uploading files' });
    return;
  }
  const apiKey = req.headers['x-api-key'] || '';
  const userId = req.headers['user-id'] || '';
  const storage_session_id = sessionIdFor(fields.kind, fields.id);
  const responseFiles = files.map((file) => {
    const fileId = `fid-${randomUUID()}`;
    if (file.content) {
      artifactInputs.set(fileId, file.content);
    }
    if (!sessions.has(storage_session_id)) {
      sessions.set(storage_session_id, []);
    }
    sessions.get(storage_session_id).push({ fileId, filename: file.filename });
    uploads.push({
      filename: file.filename,
      kind: fields.kind,
      id: fields.id,
      storage_session_id,
      fileId,
      apiKey,
      userId,
      bytes: file.bytes,
    });
    return { status: 'success', fileId, filename: file.filename };
  });
  sendJson(res, 200, {
    message: 'success',
    storage_session_id,
    files: responseFiles,
    succeeded: responseFiles.length,
    failed: 0,
  });
}

function handleRunFileVersion(body, res, label, operation) {
  const sessionId = `e2e-run-file-versions-${label}`;
  const fileId = `e2e-versioned-${label}`;
  const name = 'analysis.csv';
  const key = `${sessionId}/${fileId}`;
  const files = Array.isArray(body.files) ? body.files : [];
  const inputNames = [`e2e-run-file-versions-${label}.pdf`, `e2e-run-file-versions-${label}.csv`];
  if (!inputNames.every((filename) => files.some((file) => file.name === filename))) {
    sendJson(res, 400, { message: 'version scenario requires both current uploaded inputs' });
    return;
  }
  if (
    operation !== 'write-v1' &&
    (!generated.has(key) ||
      !files.some((file) => file.id === fileId && file.storage_session_id === sessionId))
  ) {
    sendJson(res, 400, { message: 'version scenario lost the previous sandbox output' });
    return;
  }
  if (operation !== 'inspect') {
    const content = Buffer.from(
      operation === 'write-v1' ? 'version,total\n1,30\n' : 'version,total\n2,35\n',
    );
    /** Reuse the storage identity so only LibreChat's capture can preserve earlier bytes. */
    generated.set(key, { name, content });
    sessions.set(sessionId, [{ fileId, filename: name }]);
  }
  const file = generated.get(key);
  sendJson(res, 200, {
    session_id: sessionId,
    stdout: `${operation} ${name}\n${file.content.toString('utf8')}`,
    stderr: '',
    files: [{ id: fileId, name }],
  });
}

/** Like the sandbox, it answers with the file that the program wrote. */
function handleArtifactBuild(body, res, output) {
  const input = artifactInputs.get(body.files?.[0]?.id);
  if (!input) {
    sendJson(res, 400, { message: 'the sources of the artifact were not sent' });
    return;
  }
  const sessionId = `e2e-artifact-${randomUUID()}`;
  const fileId = randomUUID();
  const content = Buffer.from(JSON.stringify(buildArtifact(input)));
  generated.set(`${sessionId}/${fileId}`, { name: output, content });
  sendJson(res, 200, {
    session_id: sessionId,
    stdout: '',
    stderr: '',
    code: 0,
    files: [{ id: fileId, name: output, storage_session_id: sessionId }],
  });
}

async function handleExec(req, res) {
  const body = await readJson(req);
  execs.push({
    authorization: req.headers.authorization,
    lang: body.lang || '',
    codeLength: typeof body.code === 'string' ? body.code.length : 0,
    fileCount: Array.isArray(body.files) ? body.files.length : 0,
    /** Which mounted files each exec received, so a spec can tell a read from a later call. */
    fileNames: Array.isArray(body.files) ? body.files.map((file) => file?.name) : [],
    code: typeof body.code === 'string' ? body.code.slice(0, 200) : '',
  });
  const exec = execs[execs.length - 1];
  res.on('close', () => {
    exec.ended = res.writableFinished ? 'answered' : 'dropped';
  });
  /** How long the program runs, in milliseconds. */
  const takes = Number(body.code?.match(/E2E_TAKES:(\d+)/)?.[1] ?? 0);
  if (takes > 0) await new Promise((resolve) => setTimeout(resolve, takes));
  const buildOutput = body.code?.match(/^artifact-build \S+ (\S+)$/)?.[1];
  if (buildOutput) {
    handleArtifactBuild(body, res, buildOutput);
    return;
  }
  const versionMarker = body.code?.match(
    /E2E_RUN_FILE_VERSION:([A-Za-z0-9-]+):(write-v1|inspect|write-v2)/,
  );
  if (versionMarker) {
    handleRunFileVersion(body, res, versionMarker[1], versionMarker[2]);
    return;
  }
  const runFileLabel = body.code?.match(/E2E_RUN_FILE_ARTIFACT:([A-Za-z0-9-]+)/)?.[1];
  if (runFileLabel) {
    const sessionId = `e2e-run-files-${runFileLabel}`;
    const fileId = `e2e-generated-${runFileLabel}`;
    const name = `e2e-run-files-${runFileLabel}.csv`;
    const content = Buffer.from('source,count\npdf,1\n');
    generated.set(`${sessionId}/${fileId}`, { name, content });
    sessions.set(sessionId, [{ fileId, filename: name }]);
    sendJson(res, 200, {
      session_id: sessionId,
      stdout: `Created ${name}\n`,
      stderr: '',
      files: [{ id: fileId, name }],
    });
    return;
  }
  /** A file that the program made and the sandbox did not keep, because it is too large. */
  const large = body.code?.match(/E2E_TOO_LARGE:(\S+)/)?.[1];
  if (large) {
    sendJson(res, 200, {
      session_id: `e2e-large-${randomUUID()}`,
      stdout: 'Made it\n',
      stderr: '',
      files: [],
      artifact_truncation: {
        code: 'artifact_truncated',
        reasons: { size: 1 },
        skipped: [large],
        skipped_count: 1,
      },
    });
    return;
  }
  /** The program that copies files into an artifact finds none of them. */
  if (body.code?.includes('for name in data["paths"]')) {
    const files = [{ code: 'file_not_found' }];
    sendJson(res, 200, {
      stdout: `${JSON.stringify({ parts: 0, files })}\n`,
      stderr: '',
      files: [],
    });
    return;
  }
  sendJson(res, 200, { stdout: 'E2E code exec ok\n', stderr: '', files: [] });
}

/** File ids set through `POST /__debug/slow-downloads` download as a long trickle, so a spec can
 *  disconnect mid-stream. `GET /__debug/downloads?fileId=` reports how many of those bodies were
 *  cut off by LibreChat closing the upstream. Keyed by file id so parallel projects stay apart. */
const slowDownloadFiles = new Set();
const closedSlowDownloads = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;

  const handle = async () => {
    if (pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (pathname === '/__debug/uploads' && req.method === 'GET') {
      sendJson(res, 200, { uploads, execs, failedUploadAttempts });
      return;
    }

    if (pathname === '/__debug/slow-downloads' && req.method === 'POST') {
      const { fileId, slow } = await readJson(req);
      if (slow === true) slowDownloadFiles.add(fileId);
      else slowDownloadFiles.delete(fileId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/__debug/downloads' && req.method === 'GET') {
      const fileId = url.searchParams.get('fileId');
      sendJson(res, 200, { closed: closedSlowDownloads.get(fileId) ?? 0 });
      return;
    }

    if (pathname === '/__debug/fail-uploads' && req.method === 'POST') {
      const { filename, status = 500, persistent = false } = await readJson(req);
      failingUploads.set(filename, { status, persistent: persistent === true });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/__debug/reset' && req.method === 'POST') {
      failingUploads.clear();
      failedUploadAttempts.length = 0;
      slowDownloadFiles.clear();
      closedSlowDownloads.clear();
      sessions.clear();
      generated.clear();
      artifactInputs.clear();
      uploads.length = 0;
      execs.length = 0;
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/v1/upload' && req.method === 'POST') {
      await handleUpload(req, res);
      return;
    }

    if (pathname === '/v1/upload/batch' && req.method === 'POST') {
      await handleUploadBatch(req, res);
      return;
    }

    if (pathname === '/v1/exec' && req.method === 'POST') {
      await handleExec(req, res);
      return;
    }

    const downloadMatch = pathname.match(/^\/v1\/download\/([^/]+)\/([^/]+)$/);
    const slowFileId = downloadMatch ? decodeURIComponent(downloadMatch[2]) : '';
    if (downloadMatch && req.method === 'GET' && slowDownloadFiles.has(slowFileId)) {
      res.writeHead(200, { 'Content-Type': 'text/csv' });
      let sent = 0;
      const timer = setInterval(() => {
        res.write(Buffer.alloc(16 * 1024, 'a'));
        if (++sent >= 600) {
          clearInterval(timer);
          res.end();
        }
      }, 50);
      res.on('close', () => {
        clearInterval(timer);
        if (!res.writableFinished) {
          closedSlowDownloads.set(slowFileId, (closedSlowDownloads.get(slowFileId) ?? 0) + 1);
        }
      });
      return;
    }
    if (downloadMatch && req.method === 'GET') {
      const key = `${decodeURIComponent(downloadMatch[1])}/${decodeURIComponent(downloadMatch[2])}`;
      const file = generated.get(key);
      if (!file) {
        sendJson(res, 404, { message: 'file not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Length': file.content.length,
        'Content-Disposition': `attachment; filename="${file.name}"`,
        'X-Original-Filename': file.name,
      });
      res.end(file.content);
      return;
    }

    const filesMatch = pathname.match(/^\/v1\/files\/([^/]+)$/);
    if (filesMatch && req.method === 'GET') {
      sendJson(res, 200, sessions.get(decodeURIComponent(filesMatch[1])) ?? []);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  };

  handle().catch((error) => {
    console.error('[e2e] fake code server error:', error);
    sendJson(res, 500, { message: 'error', error: String(error?.message ?? error) });
  });
});

keepIdleConnections(server);
server.listen(PORT, HOST, () => {
  console.log(`[e2e] fake code API listening on http://${HOST}:${server.address().port}/v1`);
});
