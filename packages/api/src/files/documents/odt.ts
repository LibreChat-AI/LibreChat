import type { Span, Table } from './table';
import { MAX_COLSPAN, MAX_DEPTH, createTable, addRow, count, toCsv, width } from './table';

/**
 * Characters that copies of repeated cells may add to one document. A repeat stands for identical
 * cells, so without a bound a few bytes of XML could multiply a long cell many times over.
 */
const MAX_COPIED = 1_000_000;

const REPEATED = /table:number-columns-repeated=["'](\d+)/;

/** The text of the document body, or of one table cell, read so far. */
interface Scope extends Span {
  text: string;
  /** Tables open around it, its own included. */
  depth: number;
  /** How many columns of its row the cell fills, each with a copy of it. */
  repeat: number;
  /** A position under a merge, whose text LibreOffice drops, as mammoth does for a .docx. */
  covered: boolean;
}

/**
 * Every cell fills one column. A merge's span is not read: the positions it hides, in its own
 * row and in the rows below, are covered cells of their own, so a declared span costs nothing.
 */
const scope = (depth: number, attributes = '', covered = false): Scope => ({
  text: '',
  depth,
  cols: 1,
  rows: 1,
  repeat: Math.min(count(attributes, REPEATED), MAX_COLSPAN),
  covered,
});

const entities: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&apos;': "'",
};

/** Find the tag end without mistaking a quoted > for the end of the tag. */
function tagEnd(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i++) {
    const c = xml[i];
    if (c === '<') {
      return -1;
    }
    if (quote !== '') {
      if (c === quote) {
        quote = '';
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}

/** Collapses spaces and tabs, drops them at line ends and keeps at most one blank line. */
const normalize = (text: string): string =>
  text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/**
 * Extracts the body text of an .odt's content.xml, one line per paragraph or heading. A table
 * becomes CSV rows set off by a blank line, as a .docx table does, so every cell stays with its
 * row and its column; a one-column table is a box or a layout, so its text reads as if it stood
 * outside the table.
 *
 * content.xml writes out every position of a table: LibreOffice follows a merged cell with a
 * covered cell for each position it hides, in its row and in the rows below. So a merged cell keeps
 * its column and the positions it covers stay empty, dropping any text a covered cell holds, as
 * LibreOffice does. A repeated cell fills as many columns as it repeats, and a row marked as
 * repeated is read once, as LibreOffice Writer reads it.
 */
export function contentToText(xml: string): string {
  const root = scope(0);
  const scopes: Scope[] = [root];
  const tables: Array<Table<Scope>> = [];
  /** Tables open inside `MAX_DEPTH` others, read as plain text of the cell around them. */
  let flat = 0;
  let budget = MAX_COPIED;

  /** Whether the innermost scope is a cell of the innermost table. */
  const inCell = (): boolean =>
    scopes.length > 1 && scopes[scopes.length - 1].depth === tables.length;

  const append = (text: string): void => {
    const current = scopes[scopes.length - 1];
    // Between a table's rows and cells there is only layout whitespace or a title, not content.
    if (text !== '' && current.depth === tables.length) {
      current.text += text;
    }
  };

  const endCell = (): void => {
    const cell = scopes.pop();
    const table = tables[tables.length - 1];
    if (!cell || !table) {
      return;
    }
    if (cell.covered) {
      cell.text = '';
    }
    table.cells.push(cell);
    // A copy costs its text and a comma; once the budget is spent, a repeat fills one column.
    const cost = cell.text.length + 1;
    const copies = Math.min(cell.repeat - 1, Math.floor(budget / cost));
    budget -= copies * cost;
    for (let i = 0; i < copies; i++) {
      table.cells.push(cell);
    }
  };

  const render = (table: Table<Scope>): string => {
    // A position under a merge ends no row, as in a .docx, so a box of merged rows is one column.
    for (const fields of table.rows) {
      while (fields.length > 0 && fields[fields.length - 1]?.covered !== false) {
        fields.pop();
      }
    }
    if (width(table) < 2) {
      return table.rows.map((fields) => fields[0]?.text ?? '').join('');
    }
    const csv = toCsv(table, (cell) => normalize(cell.text).replace(/\n+/g, '\n'));
    return csv === '' ? '' : `\n\n${csv}\n\n`;
  };

  const endTable = (): void => {
    if (inCell()) {
      endCell();
    }
    const table = tables.pop();
    if (!table) {
      return;
    }
    if (table.cells.length > 0) {
      addRow(table);
    }
    scopes[scopes.length - 1].text += render(table);
  };

  const open = (name: string, attributes: string): void => {
    if (name === 'table') {
      if (flat > 0 || tables.length >= MAX_DEPTH) {
        flat++;
      } else {
        tables.push(createTable());
      }
    } else if (
      flat === 0 &&
      tables.length > 0 &&
      (name === 'table-cell' || name === 'covered-table-cell')
    ) {
      if (inCell()) {
        endCell();
      }
      scopes.push(scope(tables.length, attributes, name === 'covered-table-cell'));
    }
  };

  const close = (name: string): void => {
    if (name === 'table') {
      if (flat > 0) {
        flat--;
      } else {
        endTable();
      }
    } else if (flat > 0 || tables.length === 0) {
      return;
    } else if (name === 'table-row') {
      if (inCell()) {
        endCell();
      }
      addRow(tables[tables.length - 1]);
    } else if ((name === 'table-cell' || name === 'covered-table-cell') && inCell()) {
      endCell();
    }
  };

  let body = false;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<', cursor);
    if (start === -1) {
      break;
    }
    if (body && cursor < start) {
      append(
        xml
          .slice(cursor, start)
          .replace(/&(?:lt|gt|amp|quot|apos);/g, (entity) => entities[entity]),
      );
    }

    // Opaque constructs have one forward search each. An unclosed construct ends
    // extraction, so its contents never get scanned again as markup.
    let end = '';
    let content = start;
    if (xml.startsWith('<!--', start)) {
      end = '-->';
      content += 4;
    } else if (xml.startsWith('<![CDATA[', start)) {
      end = ']]>';
      content += 9;
    } else if (xml.startsWith('<?', start)) {
      end = '?>';
      content += 2;
    }
    if (end !== '') {
      const stop = xml.indexOf(end, content);
      if (stop === -1) {
        return '';
      }
      if (body && end === ']]>') {
        append(xml.slice(content, stop));
      }
      cursor = stop + end.length;
      continue;
    }

    const stop = tagEnd(xml, start + 1);
    if (stop === -1) {
      return '';
    }
    cursor = stop + 1;
    const closing = xml[start + 1] === '/';
    const empty = xml[stop - 1] === '/';
    const first = start + (closing ? 2 : 1);
    let last = first;
    while (last < stop && xml[last] !== '/' && xml.charCodeAt(last) > 32) {
      last++;
    }
    const name = xml.slice(first, last);
    if (name === 'office:body') {
      if (body && closing) {
        while (tables.length > 0) {
          endTable();
        }
        return normalize(root.text);
      }
      if (!closing && !empty) {
        body = true;
      }
      continue;
    }
    if (!body) {
      continue;
    }
    if (name.startsWith('table:') || name.startsWith('loext:')) {
      const local = name.slice(6);
      if (closing) {
        close(local);
      } else {
        open(local, last < stop ? xml.slice(last, stop) : '');
        if (empty) {
          close(local);
        }
      }
    } else if (
      (closing && (name === 'text:p' || name === 'text:h')) ||
      (empty && name === 'text:line-break')
    ) {
      append('\n');
    } else if (empty && (name === 'text:tab' || name === 'text:s')) {
      append(name === 'text:tab' ? '\t' : ' ');
    }
  }
  return '';
}
