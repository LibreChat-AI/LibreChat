/** Runs the built programs next to the built server and expects the same results from both. */
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { DocumentJob, DocumentResult } from '../src/files/documents/worker.ts';
import type { PictureJob, PictureResult } from '../src/files/pictures/worker.ts';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const sharp = require('sharp');
const server = require('../dist/index.cjs');

const FIXTURES = path.join(import.meta.dirname, '../src/files/documents');
const OFFICE = 'application/vnd.openxmlformats-officedocument';
const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: `${OFFICE}.wordprocessingml.document`,
  xlsx: `${OFFICE}.spreadsheetml.sheet`,
  pptx: `${OFFICE}.presentationml.presentation`,
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odt: 'application/vnd.oasis.opendocument.text',
  csv: 'text/csv',
};

let scratch: string;
let program: string;

before(async () => {
  scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'documents-')));
  program = path.join(scratch, 'program');
  /* Outside the repository, so that a library missing from the bundle is not found by accident. */
  await cp(path.join(import.meta.dirname, 'dist'), program, { recursive: true });
});

after(() => rm(scratch, { recursive: true, force: true }));

/** Node's own permissions stand in for the service: this job's files, threads, nothing else. */
async function run(input: Buffer, job: DocumentJob): Promise<DocumentResult> {
  const cwd = await mkdtemp(path.join(scratch, 'job-'));
  await writeFile(path.join(cwd, 'input'), input);
  await writeFile(path.join(cwd, 'job.json'), JSON.stringify(job));
  const args = ['--permission', '--allow-worker', `--allow-fs-write=${cwd}${path.sep}*`];
  for (const directory of [cwd, program]) {
    args.push(`--allow-fs-read=${directory}${path.sep}*`);
  }
  const child = spawn(process.execPath, [...args, path.join(program, 'worker.cjs')], {
    cwd,
    env: {},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.once('close', resolve));
  assert.equal(code, 0, output);
  return JSON.parse(await readFile(path.join(cwd, 'result.json'), 'utf8'));
}

/** What the server reads from the same bytes, or the message it refuses them with. */
async function readOnServer(input: Buffer, name: string, mimetype: string): Promise<string> {
  const file = path.join(scratch, `server-${name}`);
  await writeFile(file, input);
  const { text } = await server.parseDocument({
    file: { path: file, size: input.length, mimetype, originalname: name },
  });
  return text;
}

function textOf(result: DocumentResult): string {
  assert.ok(result.ok && 'segments' in result, JSON.stringify(result).slice(0, 200));
  return result.segments.map(({ kind, text }) => (kind === 'page' ? `${text}\n` : text)).join('');
}

function createPdf(pages: string[], trailer = ''): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, text] of pages.entries()) {
    const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let pdf = '%PDF-1.7\n';
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [i, object] of objects.entries()) {
    table += `${String(pdf.length).padStart(10, '0')} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer}>>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}

const fixtures = (await readdir(FIXTURES)).filter((name) =>
  /^(sample.*\.\w+|empty\.xlsx)$/.test(name),
);

test('covers every format the server reads', () => {
  const found = new Set(fixtures.map((name) => name.split('.').pop()));
  for (const type of Object.keys(TYPES)) {
    assert.ok(found.has(type) || type === 'pdf' || type === 'csv', type);
  }
});

for (const name of fixtures) {
  const mimeType = TYPES[name.split('.').pop() ?? ''];

  test(`${name}: same text`, async () => {
    const input = await readFile(path.join(FIXTURES, name));
    const result = await run(input, { operation: 'text', name, mimeType });
    assert.equal(textOf(result), await readOnServer(input, name, mimeType));
  });

  if (!name.endsWith('.odt')) {
    test(`${name}: same preview`, async () => {
      const input = await readFile(path.join(FIXTURES, name));
      const result = await run(input, { operation: 'preview', name, mimeType });
      const category = server.classifyCodeArtifact(name, mimeType);
      const expected = await server.extractCodeArtifactText(input, name, mimeType, category);
      assert.ok(expected);
      assert.deepEqual(result, { ok: true, html: expected });
    });
  }
}

test('PDF: same text, one segment per page, same page count', async () => {
  const input = createPdf(['First page', 'Second page', 'Third page']);
  const result = await run(input, { operation: 'text', name: 'a.pdf', mimeType: TYPES.pdf });
  assert.deepEqual(result, {
    ok: true,
    segments: ['First page', 'Second page', 'Third page'].map((text, i) => ({
      kind: 'page',
      index: i + 1,
      text,
    })),
  });
  assert.equal(textOf(result), await readOnServer(input, 'a.pdf', TYPES.pdf));
  assert.deepEqual(await run(input, { operation: 'page-count' }), { ok: true, pages: 3 });
  assert.equal(await server.countPdfPages(input), 3);
});

test('PDF: reads text whose character map is only named, like the server', async () => {
  const helper = path.join(scratch, 'maps.mts');
  await cp(path.join(FIXTURES, '__tests__/maps.helper.ts'), helper);
  const { createMappedPdf, mappedPages } = await import(pathToFileURL(helper).href);
  const input: Buffer = createMappedPdf();
  const result = await run(input, { operation: 'text', name: 'a.pdf', mimeType: TYPES.pdf });
  assert.equal(textOf(result), mappedPages.map((page: string) => `${page}\n`).join(''));
  assert.equal(textOf(result), await readOnServer(input, 'a.pdf', TYPES.pdf));
});

test('CSV: same preview', async () => {
  const input = Buffer.from('name,amount\nA,1\nB,2\n');
  const job = { operation: 'preview', name: 'a.csv', mimeType: TYPES.csv } as const;
  const category = server.classifyCodeArtifact(job.name, job.mimeType);
  assert.deepEqual(await run(input, job), {
    ok: true,
    html: await server.extractCodeArtifactText(input, job.name, job.mimeType, category),
  });
});

test('PPTX: converts its metafiles on a thread, like the server does in a process', async () => {
  /* The workspace is CommonJS, where Node does not read a `.ts` file as a module. */
  const helper = path.join(scratch, 'emf.mts');
  await cp(path.join(FIXTURES, '__tests__/emf.helper.ts'), helper);
  const { buildEmf } = await import(pathToFileURL(helper).href);
  const zip = await JSZip.loadAsync(await readFile(path.join(FIXTURES, 'sample.pptx')));
  zip.file('ppt/media/image90.emf', buildEmf());
  const input: Buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const job = { operation: 'preview', name: 'a.pptx', mimeType: TYPES.pptx } as const;
  const result = await run(input, job);
  assert.ok(result.ok && 'html' in result);
  assert.match(result.html, /data:image\/svg\+xml;base64,/);
  const category = server.classifyCodeArtifact(job.name, job.mimeType);
  assert.equal(
    result.html,
    await server.extractCodeArtifactText(input, job.name, job.mimeType, category),
  );
});

test('an offline preview names no CDN', async () => {
  const input = await readFile(path.join(FIXTURES, 'sample.docx'));
  const job = { operation: 'preview', name: 'a.docx', mimeType: TYPES.docx } as const;
  const [online, offline] = await Promise.all([
    run(input, job),
    run(input, { ...job, offline: true }),
  ]);
  assert.ok(online.ok && 'html' in online && offline.ok && 'html' in offline);
  assert.match(online.html, /cdn\.jsdelivr\.net/);
  assert.doesNotMatch(offline.html, /cdn\.jsdelivr\.net/);
});

test('refuses with a code what the server refuses', async () => {
  const entry = '00'.repeat(32);
  const locked = createPdf(
    ['Locked'],
    `/ID [<00> <00>] /Encrypt << /Filter /Standard /V 1 /R 2 /O <${entry}> /U <${entry}> /P -4 >> `,
  );
  const manySlides = new JSZip();
  for (let i = 1; i <= 501; i++) {
    manySlides.file(`ppt/slides/slide${i}.xml`, `<p:sld><a:p><a:r><a:t>Slide ${i}</a:t></a:r></a:p></p:sld>`);
  }
  const tooManySlidesPptx = await manySlides.generateAsync({ type: 'nodebuffer' });
  const bombOdtZip = new JSZip();
  bombOdtZip.file('mimetype', 'application/vnd.oasis.opendocument.text', { compression: 'STORE' });
  bombOdtZip.file('content.xml', 'x'.repeat(51 * 1024 * 1024), { compression: 'DEFLATE' });
  const bombOdt = await bombOdtZip.generateAsync({ type: 'nodebuffer' });
  const cases = [
    { name: 'locked.pdf', input: locked, code: 'ENCRYPTED_DOCUMENT' },
    { name: 'blank.pdf', input: createPdf(['']), code: 'EMPTY_OUTPUT' },
    { name: 'broken.pdf', input: Buffer.from('not a PDF'), code: 'INVALID_DOCUMENT' },
    { name: 'broken.docx', input: Buffer.from('not a ZIP'), code: 'INVALID_DOCUMENT' },
    { name: 'large.docx', input: Buffer.alloc(15 * 1024 * 1024 + 1), code: 'INPUT_LIMIT' },
    { name: 'too-many-slides.pptx', input: tooManySlidesPptx, code: 'STRUCTURE_LIMIT' },
    { name: 'bomb.odt', input: bombOdt, code: 'DECOMPRESSION_LIMIT' },
    {
      name: 'empty.docx',
      input: await readFile(path.join(FIXTURES, 'empty.docx')),
      code: 'EMPTY_OUTPUT',
    },
    {
      name: 'empty.odt',
      input: await readFile(path.join(FIXTURES, 'empty.odt')),
      code: 'EMPTY_OUTPUT',
    },
  ];
  for (const { name, input, code } of cases) {
    const mimeType = TYPES[name.split('.')[1]];
    const result = await run(input, { operation: 'text', name, mimeType });
    assert.deepEqual(result, { ok: false, code }, name);
    await assert.rejects(readOnServer(input, name, mimeType), name);
  }
  const input = Buffer.from('plain');
  for (const operation of ['text', 'preview'] as const) {
    const result = await run(input, { operation, name: 'a.txt', mimeType: 'text/plain' });
    assert.deepEqual(result, { ok: false, code: 'UNSUPPORTED_FORMAT' });
  }
});

test('names the licences of the libraries it carries', async () => {
  const text = await readFile(path.join(program, 'LICENSES.txt'), 'utf8');
  for (const name of ['pdfjs-dist', 'mammoth', 'xlsx', 'sanitize-html', 'yauzl', 'emf-converter']) {
    assert.match(text, new RegExp(`^${name} \\d`, 'm'));
  }
});

/** The program for pictures loads `sharp`, so it runs where `node_modules` is, and unrestricted. */
async function runPicture(
  input: Buffer,
  job: PictureJob,
  overlay?: Buffer,
): Promise<{ result: PictureResult; output?: Buffer }> {
  const cwd = await mkdtemp(path.join(scratch, 'picture-'));
  await writeFile(path.join(cwd, 'input'), input);
  await writeFile(path.join(cwd, 'job.json'), JSON.stringify(job));
  if (overlay) await writeFile(path.join(cwd, 'overlay'), overlay);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'dist/pictures.cjs')], {
    cwd,
    /* No place for temporary files, as in the service. */
    env: { TMPDIR: path.join(cwd, 'none') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.once('close', resolve));
  assert.equal(code, 0, output);
  const result: PictureResult = JSON.parse(await readFile(path.join(cwd, 'result.json'), 'utf8'));
  const changed = result.ok && result.changed;
  return { result, output: changed ? await readFile(path.join(cwd, 'output')) : undefined };
}

const photo = (): Promise<Buffer> =>
  sharp({ create: { width: 1200, height: 900, channels: 3, background: '#48a' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();

test('pictures: same bytes as an upload on the server', async () => {
  const buffer = await photo();
  const uploaded = await server.prepareImageUpload({
    buffer,
    fileName: 'photo.jpg',
    outputType: 'webp',
  });
  const { result, output } = await runPicture(buffer, {
    operation: 'change',
    passes: [
      { upright: true, fit: { to: 'high', longest: 2000 } },
      { format: 'webp', unlessAlready: true },
    ],
  });
  assert.ok(result.ok);
  assert.deepEqual([result.facts.width, result.facts.height], [uploaded.width, uploaded.height]);
  assert.ok(output?.equals(uploaded.buffer));
});

test('pictures: reads the header, checks, and puts an overlay on top', async () => {
  const input = await photo();
  const inspected = await runPicture(input, { operation: 'inspect' });
  assert.ok(inspected.result.ok);
  assert.deepEqual(inspected.result.facts.upright, { width: 900, height: 1200 });

  const verified = await runPicture(input, { operation: 'verify' });
  assert.ok(verified.result.ok && !verified.result.changed);

  const overlay = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } })
    .png()
    .toBuffer();
  const labelled = await runPicture(
    input,
    {
      operation: 'change',
      passes: [{ overlay: { left: 0, top: 0 }, format: 'png' }],
      hasOverlay: true,
    },
    overlay,
  );
  const [red] = await sharp(labelled.output).raw().toBuffer();
  assert.equal(red, 255);
});

test('pictures: checks a large picture without a temporary file', async () => {
  const input = await sharp({
    create: { width: 6500, height: 6500, channels: 3, background: '#48a' },
  })
    .png()
    .toBuffer();
  const { result } = await runPicture(input, { operation: 'verify' });
  assert.ok(result.ok && !result.changed);
});

test('pictures: refuses what is no picture', async () => {
  const job: PictureJob[] = [
    { operation: 'inspect' },
    { operation: 'verify' },
    { operation: 'change', passes: [{ upright: true }] },
  ];
  for (const { result } of await Promise.all(
    job.map((entry) => runPicture(Buffer.from('no picture'), entry)),
  )) {
    assert.deepEqual(result, { ok: false, code: 'INVALID_PICTURE' });
  }
});

test('pictures: needs only sharp, in the version of the server', async () => {
  const code = await readFile(path.join(import.meta.dirname, 'dist/pictures.cjs'), 'utf8');
  const needed = [...code.matchAll(/require\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map(
    ([, name]) => name,
  );
  assert.deepEqual(
    [...new Set(needed)].filter((name) => !name.startsWith('node:') && !name.startsWith('.')),
    ['sharp'],
  );
  assert.equal(
    require('./package.json').dependencies.sharp,
    sharp.versions.sharp,
    'Set the version of sharp in packages/api/documents/package.json to the installed one',
  );
});
