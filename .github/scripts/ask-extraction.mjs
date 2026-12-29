/**
 * Runs in LibreChat's place, in its container, and has the document service read one file.
 * Used by `run-extraction.mjs`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const { EXTRACTION_URL, EXTRACTION_TOKEN_FILE = '/run/extraction/token' } = process.env;
const file = readFileSync(new URL('sample.docx', import.meta.url));

const ask = (token) =>
  fetch(new URL('/v1/extract-text', EXTRACTION_URL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'X-Extraction-Version': '1',
      'X-Extraction-Format': 'docx',
    },
    body: file,
    signal: AbortSignal.timeout(30_000),
  });

async function started() {
  for (let left = 60; ; left--) {
    try {
      return await fetch(new URL('/v1/health', EXTRACTION_URL));
    } catch (error) {
      if (left === 0) throw error;
      await sleep(1000);
    }
  }
}

await started();
const response = await ask(readFileSync(EXTRACTION_TOKEN_FILE, 'utf8').trim());
const answer = await response.json();
assert.equal(response.status, 200, JSON.stringify(answer));
assert.equal(answer.inputSha256, createHash('sha256').update(file).digest('hex'));
assert.match(answer.segments.map(({ text }) => text).join(''), /This is a sample DOCX file\./);
assert.equal((await ask('0'.repeat(64))).status, 401);
console.log(`Read as user ${process.getuid()}`);
