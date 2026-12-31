import { read, utils, SSF } from 'xlsx';
import { readFile, stat } from 'node:fs/promises';
import { workbookToText, SPREADSHEET_LIMITS, SpreadsheetLimitError } from './workbook';
import { assertSafeZipSize, ZipBombError } from './zipSafety';
import { DocumentReadError } from '../upload/errors';

/**
 * Reads a spreadsheet as CSV text on the calling thread, within `SPREADSHEET_LIMITS`. Only for a
 * process made for one file: the server calls `spreadsheetToText`, which starts such a process.
 */
export async function readSpreadsheet(filePath: string): Promise<string> {
  if ((await stat(filePath)).size > SPREADSHEET_LIMITS.inputBytes) {
    throw new SpreadsheetLimitError();
  }
  const data = await readFile(filePath);
  if (data.length > SPREADSHEET_LIMITS.inputBytes) throw new SpreadsheetLimitError();
  return parseSpreadsheetBuffer(data).catch((error) => {
    if (error instanceof SpreadsheetLimitError || error instanceof ZipBombError) {
      throw error;
    }
    const encrypted = error instanceof Error && /password|encrypt/i.test(error.message);
    throw new DocumentReadError(encrypted ? 'ENCRYPTED_DOCUMENT' : 'INVALID_DOCUMENT');
  });
}

async function parseSpreadsheetBuffer(data: Buffer): Promise<string> {
  let preserveDisplayText = false;
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b) {
    await assertSafeZipSize(data, {
      name: 'spreadsheet',
      onEntry: (name) => {
        // Same format markers SheetJS uses to select the OpenDocument parser.
        const marker = name
          .replace(/^Root Entry[\\/]/, '')
          .replace(/\\/g, '/')
          .toLowerCase();
        if (marker === 'meta-inf/manifest.xml' || marker === 'objectdata.xml') {
          preserveDisplayText = true;
        }
      },
    });
  } else {
    preserveDisplayText = data.includes(
      Buffer.from(
        'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
        data[0] === 0xff && data[1] === 0xfe ? 'utf16le' : 'utf8',
      ),
    );
  }
  // ODS stores display text in XML. Excel formatting stays deferred and budgeted.
  const workbook = read(data, {
    type: 'buffer',
    cellText: preserveDisplayText,
    cellNF: true,
    cellHTML: false,
    dense: false,
  });
  return workbookToText(workbook, utils, SSF.format);
}
