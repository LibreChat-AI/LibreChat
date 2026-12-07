import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { defaultAppearance, resolveTheme } from 'librechat-data-provider';
import { clickHouseTheme } from './themes/clickhouse';

const KNOWN_WOFF2_TAGS = [
  'cmap',
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cvt ',
  'fpgm',
  'glyf',
  'loca',
  'prep',
  'CFF ',
  'VORG',
  'EBDT',
  'EBLC',
  'gasp',
  'hdmx',
  'kern',
  'LTSH',
  'PCLT',
  'VDMX',
  'vhea',
  'vmtx',
  'BASE',
  'GDEF',
  'GPOS',
  'GSUB',
  'EBSC',
  'JSTF',
  'MATH',
  'CBDT',
  'CBLC',
  'COLR',
  'CPAL',
  'SVG ',
  'sbix',
  'acnt',
  'avar',
  'bdat',
  'bloc',
  'bsln',
  'cvar',
  'fdsc',
  'feat',
  'fmtx',
  'fvar',
  'gvar',
  'hsty',
  'just',
  'lcar',
  'mort',
  'morx',
  'opbd',
  'prop',
  'trak',
  'Zapf',
  'Silf',
  'Glat',
  'Gloc',
  'Feat',
  'Sill',
];

type FaceBlock = Record<string, string>;

function readUIntBase128(buf: Buffer, offset: number): [number, number] {
  let value = 0;
  let cursor = offset;
  for (let i = 0; i < 5; i += 1) {
    const byte = buf[cursor++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return [value, cursor];
    }
  }
  throw new Error('Malformed WOFF2 UIntBase128');
}

function readWoff2VerticalMetrics(filePath: string): {
  ascentRatio: number;
  descentRatio: number;
  lineGapRatio: number;
} {
  const buf = fs.readFileSync(filePath);
  const numTables = buf.readUInt16BE(12);
  const totalCompressedSize = buf.readUInt32BE(20);
  let offset = 48;
  const entries: Array<{ tag: string; length: number }> = [];

  for (let i = 0; i < numTables; i += 1) {
    const flags = buf[offset++];
    const tagIndex = flags & 0x3f;
    const transform = (flags >> 6) & 0x03;
    const tag =
      tagIndex === 63 ? buf.toString('ascii', offset, (offset += 4)) : KNOWN_WOFF2_TAGS[tagIndex];
    let origLength: number;
    let transformLength: number;
    [origLength, offset] = readUIntBase128(buf, offset);
    const hasTransform = tag === 'glyf' || tag === 'loca' ? transform !== 3 : transform !== 0;
    if (hasTransform) {
      [transformLength, offset] = readUIntBase128(buf, offset);
      entries.push({ tag, length: transformLength });
    } else {
      entries.push({ tag, length: origLength });
    }
  }

  const raw = zlib.brotliDecompressSync(buf.subarray(offset, offset + totalCompressedSize));
  const tables: Record<string, Buffer> = {};
  let cursor = 0;
  for (const entry of entries) {
    tables[entry.tag] = raw.subarray(cursor, cursor + entry.length);
    cursor += entry.length;
  }

  const unitsPerEm = tables.head.readUInt16BE(18);
  const ascender = tables.hhea.readInt16BE(4);
  const descender = Math.abs(tables.hhea.readInt16BE(6));
  const lineGap = tables.hhea.readInt16BE(8);

  return {
    ascentRatio: ascender / unitsPerEm,
    descentRatio: descender / unitsPerEm,
    lineGapRatio: lineGap / unitsPerEm,
  };
}

function parseFontFaces(css: string): FaceBlock[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks: FaceBlock[] = [];
  for (const match of stripped.matchAll(/@font-face\s*\{([^}]+)\}/g)) {
    const decls: FaceBlock = {};
    for (const decl of match[1].matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
      decls[decl[1].trim()] = decl[2].replace(/\s+/g, ' ').trim();
    }
    blocks.push(decls);
  }
  return blocks;
}

function parsePercent(value: string | undefined): number {
  const match = value?.match(/^(\d+(?:\.\d+)?)%$/);
  if (!match) {
    throw new Error(`Expected percentage value, got ${JSON.stringify(value)}`);
  }
  return Number(match[1]) / 100;
}

function coversWeight(descriptor: string | undefined, weight: number): boolean {
  if (!descriptor) {
    return false;
  }
  const parts = descriptor.split(/\s+/).map(Number);
  if (parts.length === 1) {
    return parts[0] === weight;
  }
  return parts.length === 2 && weight >= parts[0] && weight <= parts[1];
}

function unicodeRangeIncludes(descriptor: string | undefined, codePoint: number): boolean {
  if (!descriptor) {
    return true;
  }
  return descriptor.split(',').some((token) => {
    const match = token.trim().match(/^U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?$/);
    if (!match) {
      return false;
    }
    const start = parseInt(match[1], 16);
    const end = match[2] ? parseInt(match[2], 16) : start;
    return codePoint >= start && codePoint <= end;
  });
}

describe('Inter metric-matched fallback font faces', () => {
  const stylesheet = fs.readFileSync(path.resolve(__dirname, 'fonts.css'), 'utf8');
  const faces = parseFontFaces(stylesheet);
  const interFaces = faces.filter((face) => face['font-family'] === 'Inter');
  const fallbackFaces = faces.filter((face) => face['font-family'] === "'Inter Fallback'");

  it('declares a local fallback face for every Inter weight, style, and bold 700', () => {
    expect(interFaces).toHaveLength(6);
    expect(fallbackFaces).toHaveLength(6);

    const requiredPairs: Array<[number, string]> = [
      [400, 'normal'],
      [400, 'italic'],
      [500, 'normal'],
      [500, 'italic'],
      [600, 'normal'],
      [600, 'italic'],
      [700, 'normal'],
      [700, 'italic'],
    ];

    for (const [weight, style] of requiredPairs) {
      const match = fallbackFaces.find(
        (face) => face['font-style'] === style && coversWeight(face['font-weight'], weight),
      );
      expect(match).toBeDefined();
      expect(match?.src).not.toContain('url(');
      expect(match?.src).toContain('local(');
      expect(match?.src).toMatch(/local\('Arial/);
      expect(match?.src).toMatch(/local\('Liberation Sans/);
      expect(match?.src).toMatch(/local\('Arimo/);
    }
  });

  it('matches effective vertical metrics of checked-in Inter at size-adjust 94%', () => {
    const metrics = readWoff2VerticalMetrics(path.resolve(__dirname, 'fonts/Inter-Regular.woff2'));
    const interScale = parsePercent(interFaces[0]['size-adjust']);
    const expectedAscent = metrics.ascentRatio * interScale;
    const expectedDescent = metrics.descentRatio * interScale;

    expect(metrics.lineGapRatio).toBe(0);

    for (const face of fallbackFaces) {
      const sizeAdjust = parsePercent(face['size-adjust']);
      const effectiveAscent = sizeAdjust * parsePercent(face['ascent-override']);
      const effectiveDescent = sizeAdjust * parsePercent(face['descent-override']);
      const lineGap = parsePercent(face['line-gap-override']);

      expect(Math.abs(effectiveAscent - expectedAscent)).toBeLessThan(0.001);
      expect(Math.abs(effectiveDescent - expectedDescent)).toBeLessThan(0.001);
      expect(lineGap).toBe(0);
    }
  });

  it('scopes fallback overrides to Inter script ranges and leaves RTL and CJK untouched', () => {
    const coveredPoints = [
      0x0041, // Latin 'A'
      0x00e9, // Latin-1 'é'
      0x0391, // Greek 'Α'
      0x0410, // Cyrillic 'А'
      0x2014, // General punctuation '—'
    ];
    const excludedPoints = [
      0x05d0, // Hebrew 'א'
      0x0627, // Arabic 'ا'
      0x0905, // Devanagari 'अ'
      0x0e01, // Thai 'ก'
      0x3042, // Hiragana 'あ'
      0x4e00, // CJK Unified '一'
      0xac00, // Hangul '가'
    ];

    for (const face of fallbackFaces) {
      const range = face['unicode-range'];
      expect(range).toBeDefined();
      for (const cp of coveredPoints) {
        expect(unicodeRangeIncludes(range, cp)).toBe(true);
      }
      for (const cp of excludedPoints) {
        expect(unicodeRangeIncludes(range, cp)).toBe(false);
      }
    }
  });

  it('wires Inter Fallback into stock font defaults without altering ClickHouse branding', () => {
    const stockStack = "Inter, 'Inter Fallback', sans-serif";
    expect(defaultAppearance.fontFamily).toBe(stockStack);
    expect(defaultAppearance.displayFontFamily).toBe(stockStack);
    expect(defaultAppearance.dialogTitleFontFamily).toBe(stockStack);

    const clickHouse = resolveTheme(clickHouseTheme, 'light');
    expect(clickHouse.appearance.fontFamily).toMatch(/^"Inter", "SF Pro Display"/);
    expect(clickHouse.appearance.fontFamily).not.toContain('Inter Fallback');
  });
});
