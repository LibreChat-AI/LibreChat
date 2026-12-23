import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isConversationImportError } from '~/conversations/import';
import { readJsonExport } from './file';

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'conversation-file-'));
  path = join(dir, 'upload.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

it('reads a file that is exactly at every limit', async () => {
  const text = '[{"title":"a, [b] {c} \\" d"},[]]';
  await writeFile(path, text);
  await expect(
    readJsonExport(path, { maxEntryBytes: text.length, maxDepth: 2, maxNodes: 4 }),
  ).resolves.toEqual([{ title: 'a, [b] {c} " d' }, []]);
});

it.each([
  ['maxEntryBytes', { maxEntryBytes: 5 }, '[1,2,3]', 413],
  ['maxTotalBytes', { maxTotalBytes: 5 }, '[1,2,3]', 413],
  ['maxNodes', { maxNodes: 2 }, '[1,2,3]', 400],
  ['maxDepth', { maxDepth: 2 }, '[[[]]]', 400],
  ['the JSON format', undefined, '{"title":', 400],
])('answers a file outside %s with a status', async (_name, limits, text, statusCode) => {
  await writeFile(path, text);
  const error = await readJsonExport(path, limits).catch((reason) => reason);
  expect(isConversationImportError(error)).toBe(true);
  expect(error).toMatchObject({
    statusCode,
    body: { error: 'invalid_request', message: expect.any(String) },
  });
});

it('applies the default limits without configuration', async () => {
  await writeFile(path, '['.repeat(129) + ']'.repeat(129));
  await expect(readJsonExport(path)).rejects.toMatchObject({ statusCode: 400 });
});

it('keeps a storage failure distinct from a refused file', async () => {
  await expect(readJsonExport(join(dir, 'missing.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
