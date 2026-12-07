const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');

const limit = 64 * 1024;

const capabilities = {
  version: 1,
  operation: 'document.extract-text',
  formats: ['pdf', 'docx'],
  structure: { pdf: 'ordered pages', docx: 'document body' },
  limitations: { pdf: 'fixture text only', docx: 'fixture text only' },
  limits: {
    inputBytes: limit,
    textBytes: 1024 * 1024,
    resultBytes: 3 * 1024 * 1024,
    deadlineMs: 10000,
    maxSegments: 128,
    concurrency: 2,
    expandedBytes: 32 * 1024 * 1024,
    archiveEntries: 512,
    tableColumns: 512,
  },
};

function reply(res, status, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
  });
  res.end(bytes);
}

/** Test transport for the preview specs' synthetic one-page reports. */
async function serveExtractionFixture(req, res, path, tokenFile) {
  if (!tokenFile || req.headers.authorization !== `Bearer ${readFileSync(tokenFile, 'utf8')}`) {
    return reply(res, 401, { error: { code: 'UNAUTHORIZED' } });
  }
  if (path === '/v1/capabilities' && req.method === 'GET') {
    return reply(res, 200, capabilities);
  }
  if (
    path !== '/v1/extract-text' ||
    req.method !== 'POST' ||
    req.headers['x-extraction-format'] !== 'pdf' ||
    req.headers['x-extraction-version'] !== '1'
  ) {
    return reply(res, 400, { error: { code: 'INVALID_REQUEST' } });
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      return reply(res, 413, { error: { code: 'INPUT_LIMIT' } });
    }
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks, size);
  const text = /\((E2E-(?:original-preview|missing-original)-[a-f\d-]{36})\) Tj/.exec(
    input.toString('latin1'),
  )?.[1];
  if (text == null) {
    return reply(res, 422, { error: { code: 'INVALID_DOCUMENT' } });
  }
  return reply(res, 200, {
    version: 1,
    operation: 'document.extract-text',
    format: 'pdf',
    inputSha256: createHash('sha256').update(input).digest('hex'),
    textBytes: Buffer.byteLength(text),
    segments: [{ kind: 'page', index: 1, text }],
  });
}

module.exports = { serveExtractionFixture };
