import { crc32, deflateSync } from 'node:zlib';

/** A place the picker can browse: the user's own drive, a shortcut list, or a site's library. */
export interface Place {
  id: string;
  name: string;
  kind: 'drive' | 'recent' | 'shared' | 'site';
  /** The drive a `drive` or `site` place lists; shortcut lists gather items across drives. */
  drive?: string;
}

export interface Item {
  id: string;
  drive: string;
  name: string;
  /** Size the listing reports; the bytes served are a small stand-in for the same type. */
  size: number;
  modified: string;
  author: string;
  /** Folder this item sits in; top-level items have none. */
  parent?: string;
  folder?: boolean;
  /** Fails to download in the `download-error` scenario. */
  fails?: boolean;
}

export const places: Place[] = [
  { id: 'me', name: 'My files', kind: 'drive', drive: 'b!me' },
  { id: 'recent', name: 'Recent', kind: 'recent' },
  { id: 'shared', name: 'Shared', kind: 'shared' },
  { id: 'marketing', name: 'Marketing', kind: 'site', drive: 'b!marketing' },
  { id: 'product', name: 'Product', kind: 'site', drive: 'b!product' },
  { id: 'finance', name: 'Finance', kind: 'site', drive: 'b!finance' },
];

const KB = 1024;
const MB = 1024 * KB;

export const items: Item[] = [
  {
    id: 'me-plan',
    drive: 'b!me',
    name: 'Q1 planning',
    size: 0,
    modified: '2026-12-15T09:12:00Z',
    author: 'Avery Lee',
    folder: true,
  },
  {
    id: 'me-roadmap',
    drive: 'b!me',
    name: 'Roadmap 2027.docx',
    size: 284 * KB,
    modified: '2026-12-16T14:03:00Z',
    author: 'Avery Lee',
    parent: 'me-plan',
  },
  {
    id: 'me-okr',
    drive: 'b!me',
    name: 'Team goals.xlsx',
    size: 61 * KB,
    modified: '2026-12-11T10:40:00Z',
    author: 'Jordan Patel',
    parent: 'me-plan',
  },
  {
    id: 'me-interviews',
    drive: 'b!me',
    name: 'Customer interviews.pdf',
    size: 2.4 * MB,
    modified: '2026-12-12T16:21:00Z',
    author: 'Avery Lee',
  },
  {
    id: 'me-model',
    drive: 'b!me',
    name: 'Revenue model.xlsx',
    size: 742 * KB,
    modified: '2026-12-09T08:55:00Z',
    author: 'Morgan Chen',
  },
  {
    id: 'me-notes',
    drive: 'b!me',
    name: 'Meeting notes.md',
    size: 9 * KB,
    modified: '2026-12-17T11:30:00Z',
    author: 'Avery Lee',
  },
  {
    id: 'me-hold',
    drive: 'b!me',
    name: 'Vendor contract.pdf',
    size: 1.1 * MB,
    modified: '2026-11-28T13:02:00Z',
    author: 'Riley Okafor',
    fails: true,
  },
  {
    id: 'me-photo',
    drive: 'b!me',
    name: 'Offsite whiteboard.png',
    size: 3.6 * MB,
    modified: '2026-12-05T15:47:00Z',
    author: 'Sam Rivera',
  },
  {
    id: 'mk-brand',
    drive: 'b!marketing',
    name: 'Brand guidelines.pdf',
    size: 5.2 * MB,
    modified: '2026-12-02T09:00:00Z',
    author: 'Sam Rivera',
  },
  {
    id: 'mk-brief',
    drive: 'b!marketing',
    name: 'Campaign brief.docx',
    size: 118 * KB,
    modified: '2026-12-14T17:18:00Z',
    author: 'Riley Okafor',
  },
  {
    id: 'mk-assets',
    drive: 'b!marketing',
    name: 'Launch assets',
    size: 0,
    modified: '2026-12-10T12:00:00Z',
    author: 'Sam Rivera',
    folder: true,
  },
  {
    id: 'mk-hero',
    drive: 'b!marketing',
    name: 'Hero banner.png',
    size: 1.8 * MB,
    modified: '2026-12-10T12:04:00Z',
    author: 'Sam Rivera',
    parent: 'mk-assets',
  },
  {
    id: 'mk-social',
    drive: 'b!marketing',
    name: 'Social copy.txt',
    size: 4 * KB,
    modified: '2026-12-10T12:09:00Z',
    author: 'Riley Okafor',
    parent: 'mk-assets',
  },
  {
    id: 'pr-spec',
    drive: 'b!product',
    name: 'Search spec.docx',
    size: 356 * KB,
    modified: '2026-12-16T09:41:00Z',
    author: 'Jordan Patel',
  },
  {
    id: 'pr-release',
    drive: 'b!product',
    name: 'Release notes.md',
    size: 14 * KB,
    modified: '2026-12-17T08:15:00Z',
    author: 'Morgan Chen',
  },
  {
    id: 'pr-metrics',
    drive: 'b!product',
    name: 'Weekly metrics.csv',
    size: 22 * KB,
    modified: '2026-12-15T07:30:00Z',
    author: 'Jordan Patel',
  },
  {
    id: 'fi-budget',
    drive: 'b!finance',
    name: 'Budget FY27.xlsx',
    size: 1.3 * MB,
    modified: '2026-12-13T10:10:00Z',
    author: 'Morgan Chen',
    fails: true,
  },
  {
    id: 'fi-invoices',
    drive: 'b!finance',
    name: 'Invoices Q4.pdf',
    size: 880 * KB,
    modified: '2026-12-08T14:25:00Z',
    author: 'Morgan Chen',
  },
];

/** Shortcut lists: what the picker's Recent and Shared views gather from every drive. */
export const shortcuts: Record<'recent' | 'shared', string[]> = {
  recent: ['me-notes', 'pr-release', 'me-roadmap', 'pr-spec', 'mk-brief'],
  shared: ['mk-brand', 'pr-metrics', 'fi-invoices'],
};

export function findItem(drive: string, id: string): Item | undefined {
  return items.find((item) => item.drive === drive && item.id === id && item.folder !== true);
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function extension(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1).toLowerCase();
}

export function mimeType(name: string): string {
  return MIME[extension(name)] ?? 'application/octet-stream';
}

/** Bytes for a file: a small, valid document of the item's type, so the upload that follows works. */
export function content(item: Item): Buffer {
  const title = item.name.replace(/\.[^.]+$/, '');
  switch (extension(item.name)) {
    case 'pdf':
      return pdf(title);
    case 'png':
      return png(item.id);
    case 'docx':
      return docx(title);
    case 'xlsx':
      return xlsx(title);
    case 'csv':
      return Buffer.from('week,active,retained\n49,1204,0.81\n50,1262,0.83\n51,1310,0.84\n');
    default:
      return Buffer.from(`# ${title}\n\nSample content from the SharePoint dev mock.\n`);
  }
}

function pdf(title: string): Buffer {
  const text = title.replace(/[()\\]/g, '');
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function png(seed: string): Buffer {
  const width = 320;
  const height = 200;
  const hue = [...seed].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 255;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      rows[at] = (hue + x / 2) & 255;
      rows[at + 1] = (120 + y / 2) & 255;
      rows[at + 2] = (200 - hue / 2) & 255;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function types(overrides: Record<string, string>): string {
  const parts = Object.entries(overrides)
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join('');
  return `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${parts}</Types>`;
}

function rootRels(target: string): string {
  return `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELS}/officeDocument" Target="${target}"/></Relationships>`;
}

function docx(title: string): Buffer {
  const main = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  return zip({
    '[Content_Types].xml': types({
      '/word/document.xml':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    }),
    '_rels/.rels': rootRels('word/document.xml'),
    'word/document.xml': `${XML}<w:document xmlns:w="${main}"><w:body><w:p><w:r><w:t>${escapeXml(title)}</w:t></w:r></w:p><w:p><w:r><w:t>Sample content from the SharePoint dev mock.</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function xlsx(title: string): Buffer {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const cell = (ref: string, value: string) =>
    `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`;
  return zip({
    '[Content_Types].xml': types({
      '/xl/workbook.xml':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      '/xl/worksheets/sheet1.xml':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
    }),
    '_rels/.rels': rootRels('xl/workbook.xml'),
    'xl/workbook.xml': `${XML}<workbook xmlns="${main}" xmlns:r="${RELS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `${XML}<worksheet xmlns="${main}"><sheetData><row r="1">${cell('A1', title)}</row><row r="2">${cell('A2', 'Q1')}${cell('B2', '1200')}</row><row r="3">${cell('A3', 'Q2')}${cell('B3', '1350')}</row></sheetData></worksheet>`,
  });
}

/** A stored (uncompressed) zip: enough for the Office formats above. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
