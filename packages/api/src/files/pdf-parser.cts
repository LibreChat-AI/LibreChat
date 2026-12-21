/** Standalone process for page counting. It reads one PDF and writes one count. */
const { readFileSync } = require('node:fs') as typeof import('node:fs');
const { getDocument } = require('pdfjs-dist/legacy/build/pdf.mjs') as Pick<
  typeof import('pdfjs-dist'),
  'getDocument'
>;

export type PdfPageCount = number;

async function count(): Promise<PdfPageCount> {
  const input = readFileSync(0);
  const task = getDocument({
    data: new Uint8Array(input.buffer, input.byteOffset, input.byteLength),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    verbosity: 0,
  });
  try {
    return (await task.promise).numPages;
  } finally {
    await task.destroy();
  }
}

void count().then(
  (pages) => process.stdout.write(String(pages)),
  () => {
    process.exitCode = 1;
  },
);
