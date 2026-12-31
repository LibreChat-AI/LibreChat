import os from 'os';
import path from 'path';
import * as fs from 'fs';
import JSZip from 'jszip';
import {
  resolveUploadErrorMessage,
  resolveUploadErrorParams,
  resolveUploadErrorStatus,
} from '~/utils/files';
import { EmptyExtractedTextError, DocumentReadError, UploadRefusalError } from '../upload/errors';
import { docx, grid, paragraph } from './docx.helper';
import * as opendocument from './odt.helper';
import { parseDocument } from './crud';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ODT = 'application/vnd.oasis.opendocument.text';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** Writes `buffer` out as an upload named `name`, parses it and removes it again. */
async function parseUpload(name: string, mimetype: string, buffer: Buffer): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'document-'));
  try {
    const filePath = path.join(dir, name);
    await fs.promises.writeFile(filePath, buffer);
    const file = { originalname: name, path: filePath, mimetype };
    return (await parseDocument({ file: file as Express.Multer.File })).text;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** Writes `body` out as a .docx, parses it as an upload and removes it again. */
const parseBody = async (body: string): Promise<string> =>
  parseUpload('upload.docx', DOCX, await docx(body));

/** Writes `body` out as an .odt, parses it as an upload and removes it again. */
const parseOdt = async (body: string): Promise<string> =>
  parseUpload('upload.odt', ODT, await opendocument.odt(body));

describe('Document Parser', () => {
  test('parseDocument() parses text from docx', async () => {
    const file = {
      originalname: 'sample.docx',
      path: path.join(__dirname, 'sample.docx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 29,
      filename: 'sample.docx',
      filepath: 'document_parser',
      images: [],
      text: 'This is a sample DOCX file.\n\n',
    });
  });

  test('parseDocument() parses text from docx with mixed-case or parameterized MIME type', async () => {
    const file = {
      originalname: 'sample.docx',
      path: path.join(__dirname, 'sample.docx'),
      mimetype:
        'Application/VND.OpenXMLFormats-OfficeDocument.WordProcessingML.Document; charset=binary',
    } as Express.Multer.File;

    const document = await parseDocument({ file });
    expect(document.text).toBe('This is a sample DOCX file.\n\n');
  });

  test('parseDocument() keeps each docx table row together as CSV', async () => {
    const text = await parseBody(
      paragraph('Intro paragraph.') +
        grid(['Region', 'Product', 'Units'], ['EU', 'Cable', '12'], ['US', 'Hub', '7']) +
        paragraph('Closing paragraph.'),
    );

    expect(text).toBe(
      'Intro paragraph.\n\nRegion,Product,Units\nEU,Cable,12\nUS,Hub,7\n\nClosing paragraph.\n\n',
    );
  });

  test('parseDocument() throws EmptyExtractedTextError for a docx whose only content is an empty table', async () => {
    await expect(parseBody(grid(['', ''], [' ', '']))).rejects.toThrow(EmptyExtractedTextError);
  });

  test('parseDocument() parses text from xlsx', async () => {
    const file = {
      originalname: 'sample.xlsx',
      path: path.join(__dirname, 'sample.xlsx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 66,
      filename: 'sample.xlsx',
      filepath: 'document_parser',
      images: [],
      text: 'Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n',
    });
  });

  test.each([
    'application/vnd.ms-excel.sheet.macroEnabled.12',
    'application/vnd.ms-excel.sheet.macroenabled.12',
  ])('parseDocument() parses text from xlsm with %s', async (mimetype) => {
    const zip = await JSZip.loadAsync(
      await fs.promises.readFile(path.join(__dirname, 'sample.xlsx')),
    );
    const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
    zip.file(
      '[Content_Types].xml',
      contentTypes.replace(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
        'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
      ),
    );
    zip.file('xl/vbaProject.bin', Buffer.from('vba-project-placeholder'));
    const xlsmBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    const text = await parseUpload('macros.xlsm', mimetype, xlsmBuffer);

    expect(text).toBe('Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n');
  });

  test('parseDocument() parses text from xls', async () => {
    const file = {
      originalname: 'sample.xls',
      path: path.join(__dirname, 'sample.xls'),
      mimetype: 'application/vnd.ms-excel',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 31,
      filename: 'sample.xls',
      filepath: 'document_parser',
      images: [],
      text: 'Sheet One:\nData,on,first,sheet\n',
    });
  });

  test.each([
    'application/vnd.ms-excel.sheet.binary.macroenabled.12',
    'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  ])('parseDocument() parses text from xlsb (%s)', async (mimetype) => {
    const file = {
      originalname: 'sample.xlsb',
      path: path.join(__dirname, 'sample.xlsb'),
      mimetype,
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 66,
      filename: 'sample.xlsb',
      filepath: 'document_parser',
      images: [],
      text: 'Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n',
    });
  });

  test('parseDocument() parses text from ods', async () => {
    const file = {
      originalname: 'sample.ods',
      path: path.join(__dirname, 'sample.ods'),
      mimetype: 'application/vnd.oasis.opendocument.spreadsheet',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 66,
      filename: 'sample.ods',
      filepath: 'document_parser',
      images: [],
      text: 'Sheet One:\nData,on,first,sheet\nSecond Sheet:\nData,On\nSecond,Sheet\n',
    });
  });

  test('parseDocument() parses text from odt', async () => {
    const file = {
      originalname: 'sample.odt',
      path: path.join(__dirname, 'sample.odt'),
      mimetype: 'application/vnd.oasis.opendocument.text',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 50,
      filename: 'sample.odt',
      filepath: 'document_parser',
      images: [],
      text: 'This is a sample ODT file.\n\nIt has two paragraphs.',
    });
  });

  test('parseDocument() keeps each odt table row together as CSV', async () => {
    const text = await parseOdt(
      opendocument.paragraph('Intro paragraph.') +
        opendocument.grid(
          ['Region', 'Product', 'Units'],
          ['EU', 'Cable', '12'],
          ['US', 'Hub', '7'],
        ) +
        opendocument.paragraph('Closing paragraph.'),
    );

    expect(text).toBe(
      'Intro paragraph.\n\nRegion,Product,Units\nEU,Cable,12\nUS,Hub,7\n\nClosing paragraph.',
    );
  });

  test('parseDocument() throws for an odt whose only content is an empty table', async () => {
    await expect(parseOdt(opendocument.grid(['', ''], [' ', '']))).rejects.toThrow(
      EmptyExtractedTextError,
    );
  });

  test('parseDocument() throws for odt with no extractable text', async () => {
    const file = {
      originalname: 'empty.odt',
      path: path.join(__dirname, 'empty.odt'),
      mimetype: 'application/vnd.oasis.opendocument.text',
    } as Express.Multer.File;

    await expect(parseDocument({ file })).rejects.toThrow(EmptyExtractedTextError);
  });

  test('parseDocument() aborts decompression when content.xml exceeds the size limit', async () => {
    const zip = new JSZip();
    zip.file('mimetype', 'application/vnd.oasis.opendocument.text', { compression: 'STORE' });
    zip.file('content.xml', 'x'.repeat(51 * 1024 * 1024), { compression: 'DEFLATE' });
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    const tmpPath = path.join(__dirname, 'bomb.odt');
    await fs.promises.writeFile(tmpPath, buf);
    try {
      const file = {
        originalname: 'bomb.odt',
        path: tmpPath,
        mimetype: 'application/vnd.oasis.opendocument.text',
      } as Express.Multer.File;
      let thrown: unknown;
      try {
        await parseDocument({ file });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(UploadRefusalError);
      expect(resolveUploadErrorStatus(thrown)).toBe(413);
      expect(resolveUploadErrorMessage(thrown as Error, undefined, false)).toBe(
        'com_error_files_decompressed_size_limit',
      );
      expect(resolveUploadErrorMessage(thrown as Error, undefined, true)).toBe(
        'com_error_files_decompressed_size_limit',
      );
      expect(resolveUploadErrorParams(thrown)).toEqual({ 0: 50 });
    } finally {
      await fs.promises.unlink(tmpPath);
    }
  });

  test('parseDocument() decodes XML entities and normalizes tab and spacing elements to spaces from odt', async () => {
    const file = {
      originalname: 'sample-entities.odt',
      path: path.join(__dirname, 'sample-entities.odt'),
      mimetype: 'application/vnd.oasis.opendocument.text',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 19,
      filename: 'sample-entities.odt',
      filepath: 'document_parser',
      images: [],
      text: 'AT&T and A>B\n\nx y z',
    });
  });

  test.each([
    'application/msexcel',
    'application/x-msexcel',
    'application/x-ms-excel',
    'application/x-excel',
    'application/x-dos_ms_excel',
    'application/xls',
    'application/x-xls',
  ])('parseDocument() parses xls with variant MIME type: %s', async (mimetype) => {
    const file = {
      originalname: 'sample.xls',
      path: path.join(__dirname, 'sample.xls'),
      mimetype,
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 31,
      filename: 'sample.xls',
      filepath: 'document_parser',
      images: [],
      text: 'Sheet One:\nData,on,first,sheet\n',
    });
  });

  test('parseDocument() parses text from pptx', async () => {
    const file = {
      originalname: 'sample.pptx',
      path: path.join(__dirname, 'sample.pptx'),
      mimetype: PPTX,
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 36,
      filename: 'sample.pptx',
      filepath: 'document_parser',
      images: [],
      text: 'Slide 1\nLibreChat conversion fixture',
    });
  });

  test('parseDocument() throws for a pptx whose slides hold no text', async () => {
    const zip = new JSZip();
    zip.file('ppt/slides/slide1.xml', '<p:sld><a:p></a:p></p:sld>');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await expect(parseUpload('empty.pptx', PPTX, buffer)).rejects.toThrow(EmptyExtractedTextError);
  });

  test('parseDocument() throws error for unhandled document type', async () => {
    const file = {
      originalname: 'nonexistent.file',
      path: path.join(__dirname, 'nonexistent.file'),
      mimetype: 'application/invalid',
    } as Express.Multer.File;

    await expect(parseDocument({ file })).rejects.toThrow(
      'Unsupported file type in document parser: application/invalid',
    );
  });

  test('parseDocument() throws error for empty document', async () => {
    const file = {
      originalname: 'empty.docx',
      path: path.join(__dirname, 'empty.docx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    } as Express.Multer.File;

    await expect(parseDocument({ file })).rejects.toThrow(EmptyExtractedTextError);
  });

  test('parseDocument() rejects files exceeding the pre-parse size limit', async () => {
    const file = {
      originalname: 'oversized.docx',
      path: path.join(__dirname, 'sample.docx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 16 * 1024 * 1024,
    } as Express.Multer.File;

    let thrown: unknown;
    try {
      await parseDocument({ file });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(thrown)).toBe(413);
    expect((thrown as Error).message).toMatch(/exceeds the 15MB document parser limit \(16MB\)/);
    expect(resolveUploadErrorMessage(thrown as Error, undefined, false)).toBe(
      'com_error_files_document_parser_limit',
    );
    expect(resolveUploadErrorMessage(thrown as Error, undefined, true)).toBe(
      'com_error_files_document_parser_limit',
    );
    expect(resolveUploadErrorParams(thrown)).toEqual({ 0: 15 });
  });

  test('parseDocument() allows files exactly at the size limit boundary', async () => {
    const file = {
      originalname: 'sample.docx',
      path: path.join(__dirname, 'sample.docx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 15 * 1024 * 1024,
    } as Express.Multer.File;

    await expect(parseDocument({ file })).resolves.toBeDefined();
  });

  test('parseDocument() parses empty xlsx with only sheet name', async () => {
    const file = {
      originalname: 'empty.xlsx',
      path: path.join(__dirname, 'empty.xlsx'),
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    } as Express.Multer.File;

    const document = await parseDocument({ file });

    expect(document).toEqual({
      bytes: 8,
      filename: 'empty.xlsx',
      filepath: 'document_parser',
      images: [],
      text: 'Empty:\n\n',
    });
  });

  test('xlsx exports read and utils as named imports', async () => {
    const { read, utils } = await import('xlsx');
    expect(typeof read).toBe('function');
    expect(typeof utils?.sheet_to_csv).toBe('function');
  });

  test('parseDocument() throws DocumentReadError for damaged or encrypted office documents', async () => {
    const ole2 = Buffer.from([
      0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const junk = Buffer.from('not a valid document');
    await expect(parseUpload('locked.docx', DOCX, ole2)).rejects.toMatchObject({
      name: 'DocumentReadError',
      code: 'ENCRYPTED_DOCUMENT',
      userErrorStatusCode: 422,
    });
    await expect(parseUpload('damaged.pptx', PPTX, junk)).rejects.toMatchObject({
      name: 'DocumentReadError',
      userErrorStatusCode: 422,
    });
    await expect(parseUpload('damaged.odt', ODT, junk)).rejects.toMatchObject({
      name: 'DocumentReadError',
      userErrorStatusCode: 422,
    });
    const zip = new JSZip();
    zip.file('mimetype', 'application/vnd.ms-excel.sheet.binary.macroenabled.12');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    await expect(
      parseUpload('malformed.xlsb', 'application/vnd.ms-excel.sheet.binary.macroenabled.12', buf),
    ).rejects.toBeInstanceOf(DocumentReadError);
  });
});
