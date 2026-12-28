import { SpreadsheetLimitError } from './workbook';
import { ZipBombError } from './zipSafety';
import { readSpreadsheet } from './excel';

export type SpreadsheetReply = { ok: true; text: string } | { ok: false; limited: boolean };

async function run(filePath: string): Promise<void> {
  let reply: SpreadsheetReply;
  try {
    reply = { ok: true, text: await readSpreadsheet(filePath) };
  } catch (error) {
    reply = {
      ok: false,
      limited: error instanceof SpreadsheetLimitError || error instanceof ZipBombError,
    };
  }
  process.send?.(reply, () => process.disconnect());
}

void run(process.argv[2]);
