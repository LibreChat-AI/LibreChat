/** Small, valid PDFs with distinct text on every page and an optional nested page tree. */
export function createPdf(name: string, pages: number, depth = 0): Buffer {
  const objects = [
    '',
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const kids: string[] = [];
  for (let page = 1; page <= pages; page++) {
    const index = objects.length;
    const text = name === 'blank' ? '' : `Document ${name} page ${page}`;
    const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    kids.push(`${index} 0 R`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${index + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  if (depth > 0) {
    const start = objects.length;
    objects[2] = `<< /Type /Pages /Kids [${start} 0 R] /Count ${pages} >>`;
    for (let i = 0; i < depth; i++) {
      const parent = i === 0 ? 2 : start + i - 1;
      const children = i === depth - 1 ? kids.join(' ') : `${start + i + 1} 0 R`;
      objects.push(`<< /Type /Pages /Parent ${parent} 0 R /Kids [${children}] /Count ${pages} >>`);
    }
    for (let i = 4; i < start; i += 2) {
      objects[i] = objects[i].replace('/Parent 2 0 R', `/Parent ${start + depth - 1} 0 R`);
    }
  }
  let pdf = '%PDF-1.7\n';
  const offsets = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const startXref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}
