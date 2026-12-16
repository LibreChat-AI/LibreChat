import type { CellObject, Range, WorkSheet, utils as SheetUtils } from 'xlsx';

export const MAX_SHEET_ROWS = 1_048_576;
export const MAX_SHEET_COLS = 16_384;

const CELL_ADDRESS_RE = /^[A-Z]+[1-9]\d*$/;

export function isValidSheetRange(range: Range): boolean {
  const coordinates = [range.s.r, range.s.c, range.e.r, range.e.c];
  return (
    !coordinates.some((n) => !Number.isSafeInteger(n) || n < 0) &&
    range.e.r >= range.s.r &&
    range.e.c >= range.s.c &&
    range.e.r < MAX_SHEET_ROWS &&
    range.e.c < MAX_SHEET_COLS
  );
}

function hasCellContent(cell: CellObject | undefined): boolean {
  if (!cell) {
    return false;
  }
  if (cell.v != null) {
    if (cell.t === 'z') {
      return false;
    }
    if (cell.v !== '') {
      return true;
    }
    return (
      (typeof cell.w === 'string' && cell.w !== '') || (typeof cell.h === 'string' && cell.h !== '')
    );
  }
  return cell.f != null && !cell.F;
}

/**
 * Shrinks a worksheet's declared range (`!ref`) so it ends at the last cell holding a value or an
 * uncached formula, keeping its original top-left corner. Excel widens the range to whole columns
 * or rows when formatting spans them (e.g. `A1:Z1048576`); SheetJS serializers walk every cell of
 * that range, so a few-KB workbook would otherwise render megabytes of empty cells or exceed the
 * traversal limits. Only ever shrinks valid sparse sheets: inverted, malformed, or out-of-bounds
 * ranges are left for the caller to reject, dense worksheets are left untouched, and cells outside
 * the declared range are ignored. Removes `!ref` when the range holds no content.
 */
export function trimSheetRange(worksheet: WorkSheet, utils: typeof SheetUtils): void {
  const ref = worksheet['!ref'];
  if (!ref || worksheet['!data']) {
    return;
  }
  const range = utils.decode_range(ref);
  if (!isValidSheetRange(range)) {
    return;
  }
  const { s, e } = range;
  let maxRow = -1;
  let maxCol = -1;
  for (const address in worksheet) {
    if (
      !Object.prototype.hasOwnProperty.call(worksheet, address) ||
      address.charCodeAt(0) === 33 ||
      !CELL_ADDRESS_RE.test(address)
    ) {
      continue;
    }
    if (!hasCellContent(worksheet[address] as CellObject | undefined)) {
      continue;
    }
    const { r, c } = utils.decode_cell(address);
    if (r < s.r || r > e.r || c < s.c || c > e.c) {
      continue;
    }
    if (r > maxRow) {
      maxRow = r;
    }
    if (c > maxCol) {
      maxCol = c;
    }
  }
  if (maxRow < 0) {
    delete worksheet['!ref'];
    return;
  }
  worksheet['!ref'] = utils.encode_range({ s, e: { r: maxRow, c: maxCol } });
}
