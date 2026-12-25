/** Minimal valid little-endian EMF: header, brush, select, rectangle, EOF. */
export function buildEmf(): Buffer {
  const parts: Buffer[] = [];
  const rec = (type: number, size: number, ...ints: number[]): Buffer => {
    const b = Buffer.alloc(size);
    b.writeUInt32LE(type, 0);
    b.writeUInt32LE(size, 4);
    ints.forEach((v, i) => b.writeInt32LE(v | 0, 8 + i * 4));
    return b;
  };
  const header = rec(
    1,
    108,
    0,
    0,
    99,
    49, // bounds
    0,
    0,
    2645,
    1322, // frame
    0x464d4520, // signature
    0x10000, // version
    0, // bytes (patched below)
    5, // records
    2, // handles (u32 + reserved u16 packed)
    0, // nDescription
    0, // offDescription
    0, // nPalEntries
    1920,
    1080, // device
    508,
    286, // millimeters
  );
  parts.push(header);
  parts.push(rec(39, 24, 1, 0, 0x00ff0000, 0));
  parts.push(rec(37, 12, 1));
  parts.push(rec(43, 24, 0, 0, 99, 49));
  parts.push(rec(14, 20, 0, 16, 20));
  const out = Buffer.concat(parts);
  out.writeUInt32LE(out.length, 48);
  return out;
}

/** Placeable WMF: header, SETWINDOWEXT, RECTANGLE, EOF. */
export function buildWmf(): Buffer {
  const rec = (func: number, ...words: number[]): Buffer => {
    const b = Buffer.alloc(6 + words.length * 2);
    b.writeUInt32LE(b.length / 2, 0);
    b.writeUInt16LE(func, 4);
    words.forEach((w, i) => b.writeInt16LE(w, 6 + i * 2));
    return b;
  };
  const placeable = Buffer.alloc(22);
  placeable.writeUInt32LE(0x9ac6cdd7, 0);
  placeable.writeInt16LE(99, 10);
  placeable.writeInt16LE(49, 12);
  placeable.writeUInt16LE(1440, 14);
  const header = Buffer.alloc(18);
  header.writeUInt16LE(1, 0);
  header.writeUInt16LE(9, 2);
  header.writeUInt16LE(0x300, 4);
  const body = Buffer.concat([rec(0x020c, 49, 99), rec(0x041b, 49, 99, 0, 0), rec(0)]);
  header.writeUInt32LE((18 + body.length) / 2, 6);
  return Buffer.concat([placeable, header, body]);
}

/** EMF with `n` no-output SETBKMODE records between the header and EOF. */
export function buildEmfWithRecords(n: number): Buffer {
  const base = buildEmf();
  const ellipse = Buffer.alloc(12);
  ellipse.writeUInt32LE(18, 0);
  ellipse.writeUInt32LE(12, 4);
  ellipse.writeUInt32LE(1, 8);
  const out = Buffer.concat([
    base.subarray(0, base.length - 20),
    ...Array(n).fill(ellipse),
    base.subarray(base.length - 20),
  ]);
  out.writeUInt32LE(out.length, 48);
  return out;
}

/** Placeable WMF with `n` 6-byte records (header + `n` records). */
export function buildWmfWithRecords(n: number): Buffer {
  const placeable = Buffer.alloc(22);
  placeable.writeUInt32LE(0x9ac6cdd7, 0);
  placeable.writeInt16LE(99, 10);
  placeable.writeInt16LE(49, 12);
  placeable.writeUInt16LE(1440, 14);
  const header = Buffer.alloc(18);
  header.writeUInt16LE(1, 0);
  header.writeUInt16LE(9, 2);
  header.writeUInt16LE(0x300, 4);
  const nop = Buffer.alloc(6);
  nop.writeUInt32LE(3, 0); /* 3 words = 6 bytes */
  nop.writeUInt16LE(0x001e, 4); /* META_SAVEDC */
  const eof = Buffer.alloc(6);
  eof.writeUInt32LE(3, 0);
  eof.writeUInt16LE(0, 4);
  const body = Buffer.concat([...Array(Math.max(0, n - 1)).fill(nop), eof]);
  header.writeUInt32LE((18 + body.length) / 2, 6);
  return Buffer.concat([placeable, header, body]);
}

/**
 * EMF whose EMF+ part defines an ARGB bitmap of `side` x `side` pixels, of which the file holds
 * one row. `seed` makes files differ.
 */
export function buildEmfWithBitmap(side: number, seed = 0): Buffer {
  const plus = (type: number, flags: number, ...ints: number[]): Buffer => {
    const b = Buffer.alloc(12 + ints.length * 4);
    b.writeUInt16LE(type, 0);
    b.writeUInt16LE(flags, 2);
    b.writeUInt32LE(b.length, 4);
    b.writeUInt32LE(ints.length * 4, 8);
    ints.forEach((v, i) => b.writeInt32LE(v | 0, 12 + i * 4));
    return b;
  };
  const version = 0xdbc01002;
  const records = Buffer.concat([
    plus(0x4001, 1, version, 1, 96, 96),
    plus(0x4008, 0x500, version, 1, side, side, 0, 0x26200a, 0, seed),
    plus(0x4002, 0),
  ]);
  const comment = Buffer.alloc(16);
  comment.writeUInt32LE(70, 0);
  comment.writeUInt32LE(comment.length + records.length, 4);
  comment.writeUInt32LE(4 + records.length, 8);
  comment.writeUInt32LE(0x2b464d45, 12);
  const base = buildEmf();
  const out = Buffer.concat([
    base.subarray(0, base.length - 20),
    comment,
    records,
    base.subarray(base.length - 20),
  ]);
  out.writeUInt32LE(out.length, 48);
  return out;
}
