import JSZip from 'jszip';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { conversationImportsSchema } from 'librechat-data-provider';
import { ZipBombError } from '~/files/documents/zipSafety';
import { InvalidExport, openExport } from './archive';

const limits = conversationImportsSchema.parse({});
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'conversation-export-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function source(input: JSZip | string, overrides = {}) {
  const path = join(dir, 'upload');
  const controller = new AbortController();
  await writeFile(
    path,
    typeof input === 'string'
      ? input
      : await input.generateAsync({
          type: 'nodebuffer',
          compression: 'DEFLATE',
        }),
  );
  async function* readExport(input: Parameters<typeof openExport>[0]) {
    const archive = await openExport(input);
    try {
      yield* archive.shards();
    } finally {
      await archive.close();
    }
  }
  const stream = readExport({
    path,
    limits: { ...limits, ...overrides },
    signal: controller.signal,
  });
  return { stream, controller, path };
}

it('uses the manifest order and rejects missing shards instead of importing a partial history', async () => {
  const zip = new JSZip()
    .file(
      'export_manifest.json',
      JSON.stringify({
        logical_files: { 'conversations.json': { files: ['b.json', 'a.json'] } },
      }),
    )
    .file('b.json', '[2]')
    .file('conversations.json', '[3]');
  await expect((await source(zip)).stream.next()).rejects.toThrow(InvalidExport);
  zip.file('a.json', '[1]');
  const { stream } = await source(zip);
  expect((await stream.next()).value).toEqual([2]);
  expect((await stream.next()).value).toEqual([1]);
  expect((await stream.next()).done).toBe(true);
});

it('stops between large numbered shards on cancellation', async () => {
  const zip = new JSZip()
    .file('conversations-10.json', '[10]')
    .file('conversations-2.json', ' '.repeat(2 ** 21) + '[2]');
  const { stream, controller } = await source(zip);
  expect((await stream.next()).value).toEqual([2]);
  controller.abort();
  await expect(stream.next()).rejects.toThrow();
});

it('rejects unsafe paths even for unrelated entries', async () => {
  const zip = new JSZip().file('conversations.json', '[1]').file('../asset', 'x');
  await expect((await source(zip)).stream.next()).rejects.toThrow(InvalidExport);
});

it.each([{ maxEntries: 1 }, { maxEntryBytes: 4 }, { maxTotalBytes: 9 }])(
  'enforces archive limits %j',
  async (overrides) => {
    const zip = new JSZip().file('conversations.json', '[123]').file('asset', '12345');
    await expect((await source(zip, overrides)).stream.next()).rejects.toThrow(ZipBombError);
  },
);

it.each([{ maxDepth: 1 }, { maxNodes: 2 }])('bounds JSON structure %j', async (overrides) => {
  const { stream } = await source('[[1,2]]', overrides);
  await expect(stream.next()).rejects.toThrow(ZipBombError);
});

it('applies the byte limit to UTF-8 JSON with no file extension', async () => {
  const text = '["é"]';
  const size = Buffer.byteLength(text);
  await expect((await source(text, { maxEntryBytes: size - 1 })).stream.next()).rejects.toThrow(
    ZipBombError,
  );
  const { stream } = await source(text, { maxEntryBytes: size });
  expect((await stream.next()).value).toEqual(['é']);
  await stream.return(undefined);
});

it('reads attachments from the same directory as the selected export', async () => {
  const zip = new JSZip()
    .file('export/conversations.json', '[1]')
    .file('export/file-1.dat', 'attached')
    .file('file-1.dat', 'unrelated');
  const { path, controller } = await source(zip);
  const archive = await openExport({ path, signal: controller.signal, limits });
  try {
    await archive.shards().next();
    expect((await archive.asset('file-1')?.read())?.toString()).toBe('attached');
  } finally {
    await archive.close();
  }
});
