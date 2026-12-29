/**
 * Lines whose fonts name a character map without including it, as many PDFs from East Asia do.
 * Only the map tells which characters the codes stand for.
 */
const LINES = [
  { map: '90ms-RKSJ-H', ordering: 'Japan1', codes: '90bf8b818f91', text: '請求書' },
  { map: 'GBK-EUC-H', ordering: 'GB1', codes: 'b7a2c6b1', text: '发票' },
  { map: 'KSCms-UHC-H', ordering: 'Korea1', codes: 'b0e8bbeabcad', text: '계산서' },
  /** Vertical text uses a second map that builds on the horizontal one. */
  { map: '90ms-RKSJ-V', ordering: 'Japan1', codes: '8a948eae89ef8ed0', text: '株式会社' },
] as const;

const LATIN = 'Total 12,800';

/** What is read from each page. The end of a line comes out as two spaces. */
export const mappedPages: string[] = LINES.map(({ text }) => `${text}  ${LATIN}`);

/** A PDF with one page for each line, which also has Latin text in an ordinary font. */
export function createMappedPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${LINES.length} /Kids [${LINES.map((_, i) => `${5 + i * 4} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /FontDescriptor /FontName /Mapped /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>',
  ];
  for (const { map, ordering, codes } of LINES) {
    const page = objects.length + 1;
    const content = `BT /F2 12 Tf 72 720 Td <${codes}> Tj ET BT /F1 12 Tf 72 600 Td (${LATIN}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      `<< /Type /Font /Subtype /Type0 /BaseFont /Mapped /Encoding /${map} /DescendantFonts [${page + 3} 0 R] >>`,
      `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Mapped /FontDescriptor 4 0 R /CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 2 >> >>`,
    );
  }
  let pdf = '%PDF-1.7\n';
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const [i, object] of objects.entries()) {
    table += `${String(pdf.length).padStart(10, '0')} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}
