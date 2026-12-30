import { DocumentReadError } from '../upload/errors';
import { SpreadsheetLimitError } from './workbook';
import { ZipBombError } from './zipSafety';
import { readSpreadsheet } from './excel';

export type SpreadsheetReply =
  | { ok: true; text: string }
  | { ok: false; limited: boolean; unreadable?: 'ENCRYPTED_DOCUMENT' | 'INVALID_DOCUMENT' };

async function run(filePath: string): Promise<void> {
  let reply: SpreadsheetReply;
  try {
    reply = { ok: true, text: await readSpreadsheet(filePath) };
  } catch (error) {
    if (error instanceof DocumentReadError) {
      reply = {
        ok: false,
        limited: false,
        unreadable: error.code === 'ENCRYPTED_DOCUMENT' ? 'ENCRYPTED_DOCUMENT' : 'INVALID_DOCUMENT',
      };
    } else {
      reply = {
        ok: false,
        limited: error instanceof SpreadsheetLimitError || error instanceof ZipBombError,
      };
    }
  }
  process.send?.(reply, () => process.disconnect());
}

void run(process.argv[2]);
