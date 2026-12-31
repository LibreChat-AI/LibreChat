import { MAX_PDF_GAP_RANGES } from 'librechat-data-provider';
import type { PdfGaps } from 'librechat-data-provider';

export type DocumentText = { text: string; pdfGaps?: PdfGaps };

/** Preserve the newline after every page, including empty and final pages. */
export function joinPdfPages(pages: string[]): DocumentText {
  const ranges: number[][] = [];
  let missing = 0;
  for (let i = 0; i < pages.length; i++) {
    if (/\S/.test(pages[i])) {
      continue;
    }
    missing++;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === i) {
      last[1]++;
    } else if (ranges.length < MAX_PDF_GAP_RANGES) {
      ranges.push([i + 1, i + 1]);
    }
  }
  const text = pages.join('\n') + (pages.length ? '\n' : '');
  return missing && missing < pages.length
    ? { text, pdfGaps: { total: pages.length, missing, ranges } }
    : { text };
}
