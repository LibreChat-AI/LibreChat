import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { FileSources } from 'librechat-data-provider';
import { UnsupportedTextEncodingError } from './upload/errors';
import { resolveUploadErrorMessage } from '~/utils/files';
import { decodeTextBuffer } from './decode';
import { parseTextNative } from './text';

function toUtf16Be(text: string): Buffer {
  const buf = Buffer.from(text, 'utf16le');
  buf.swap16();
  return buf;
}

describe('decodeTextBuffer', () => {
  it('decodes UTF-8 with and without BOM and strips a leading BOM', () => {
    const sample = 'Caf\u00e9 menu\n\u65e5\u672c\u8a9e\n';
    expect(decodeTextBuffer(Buffer.from(sample, 'utf8'))).toBe(sample);
    expect(
      decodeTextBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample)])),
    ).toBe(sample);
  });

  it('decodes UTF-16 LE and BE with BOM (including surrogate pairs and BOM-only files)', () => {
    const sample = 'Caf\u00e9 \u{1f950}\nCODEWORD: papaya\n';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), toUtf16Be(sample)]);

    expect(decodeTextBuffer(le)).toBe(sample);
    expect(decodeTextBuffer(be)).toBe(sample);
    expect(decodeTextBuffer(Buffer.from([0xff, 0xfe]))).toBe('');
    expect(decodeTextBuffer(Buffer.from([0xfe, 0xff]))).toBe('');
    expect(decodeTextBuffer(Buffer.alloc(0))).toBe('');
  });

  it('decodes BOMless UTF-16 LE and BE text', () => {
    const sample = 'Caf\u00e9 menu\nCODEWORD: papaya\n';
    expect(decodeTextBuffer(Buffer.from(sample, 'utf16le'))).toBe(sample);
    expect(decodeTextBuffer(toUtf16Be(sample))).toBe(sample);
  });

  it('decodes Latin-1 and Windows-1252 text when strict UTF-8 fails', () => {
    const latin1 = 'Cr\u00e8me br\u00fbl\u00e9e\nCODEWORD: guava\n';
    expect(decodeTextBuffer(Buffer.from(latin1, 'latin1'))).toBe(latin1);

    // Windows-1252: 0x80 = euro sign, 0x97 = U+2014, 0xE9 = e-acute
    const win1252 = Buffer.from([0x37, 0x20, 0x80, 0x20, 0x97, 0x20, 0x63, 0x61, 0x66, 0xe9]);
    expect(decodeTextBuffer(win1252)).toBe('7 \u20ac \u2014 caf\u00e9');
  });

  it('rejects UTF-32, corrupt UTF-16/UTF-8 BOM payloads, and binary data with a 400 user error', () => {
    const invalidInputs = [
      // UTF-32 LE BOM + 'A' (must not be misread as UTF-16 LE)
      Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]),
      // UTF-32 BE BOM + 'A'
      Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]),
      // Truncated UTF-16 LE (odd byte length)
      Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]),
      // UTF-8 BOM followed by invalid UTF-8
      Buffer.from([0xef, 0xbb, 0xbf, 0xe8, 0x6d]),
      // PNG binary signature with NUL bytes
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      // Unassigned Windows-1252 byte (e.g. Shift-JIS lead byte 0x81)
      Buffer.from([0x81, 0x42, 0x61, 0x62]),
    ];

    for (const input of invalidInputs) {
      let caught: unknown;
      try {
        decodeTextBuffer(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(UnsupportedTextEncodingError);
      const err = caught as UnsupportedTextEncodingError;
      expect(err.userErrorStatusCode).toBe(400);
      expect(resolveUploadErrorMessage(err, 'Error processing file', false)).toContain(
        'Unable to extract text from',
      );
      expect(resolveUploadErrorMessage(err, 'Error processing file', true)).toBe(
        'Unable to extract text from file',
      );
    }
  });
});

describe('parseTextNative with real files', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'librechat-text-encoding-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeTempFile(name: string, data: Buffer): Promise<Express.Multer.File> {
    const filePath = path.join(tmpDir, name);
    await fs.writeFile(filePath, data);
    return {
      fieldname: 'file',
      originalname: name,
      encoding: '7bit',
      mimetype: 'text/plain',
      size: data.length,
      destination: tmpDir,
      filename: name,
      path: filePath,
    } as Express.Multer.File;
  }

  it('decodes UTF-16 LE, UTF-16 BE, and Latin-1 files into clean UTF-8 text and byte counts', async () => {
    const utf16Text = 'Caf\u00e9 menu\nCODEWORD: papaya\n';
    const leFile = await writeTempFile(
      'utf16le.txt',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]),
    );
    const beFile = await writeTempFile(
      'utf16be.txt',
      Buffer.concat([Buffer.from([0xfe, 0xff]), toUtf16Be(utf16Text)]),
    );
    const latin1Text = 'Cr\u00e8me br\u00fbl\u00e9e\nCODEWORD: guava\n';
    const latin1File = await writeTempFile('latin1.txt', Buffer.from(latin1Text, 'latin1'));

    await expect(parseTextNative(leFile)).resolves.toEqual({
      text: utf16Text,
      bytes: Buffer.byteLength(utf16Text, 'utf8'),
      source: FileSources.text,
    });
    await expect(parseTextNative(beFile)).resolves.toEqual({
      text: utf16Text,
      bytes: Buffer.byteLength(utf16Text, 'utf8'),
      source: FileSources.text,
    });
    await expect(parseTextNative(latin1File)).resolves.toEqual({
      text: latin1Text,
      bytes: Buffer.byteLength(latin1Text, 'utf8'),
      source: FileSources.text,
    });
  });

  it('refuses binary payloads masquerading as text/plain', async () => {
    const binaryFile = await writeTempFile(
      'fake.txt',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );

    await expect(parseTextNative(binaryFile)).rejects.toBeInstanceOf(UnsupportedTextEncodingError);
  });
});
