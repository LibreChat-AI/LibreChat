/** What decides how a PNG looks. The parts of an animation are not here, so its still picture stays. */
const PNG_CHUNKS: ReadonlySet<string> = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'gAMA',
  'cHRM',
  'sRGB',
  'iCCP',
  'sBIT',
  'bKGD',
  'pHYs',
  'cICP',
  'mDCV',
  'cLLI',
]);
const PNG_SIGNATURE_BYTES = 8;
/** Length, type and checksum around the data of a chunk. */
const PNG_CHUNK_FRAME_BYTES = 12;

const JPEG_START = 0xd8;
const JPEG_END = 0xd9;
const JPEG_SCAN = 0xda;
const JPEG_JFIF = 0xe0;
const JPEG_ICC = 0xe2;
const JPEG_ADOBE = 0xee;
/** Frame headers (C0 to CF, with the Huffman and arithmetic tables), quantization, lines, restarts. */
const JPEG_TABLES: ReadonlySet<number> = new Set([
  ...Array.from({ length: 16 }, (_, index) => 0xc0 + index).filter((marker) => marker !== 0xc8),
  0xdb,
  0xdc,
  0xdd,
]);
const JFIF_HEADER_BYTES = 14;

/**
 * More chunks or segments than this are left to the encoder, so that a file made of tiny ones costs
 * this process neither time nor memory. Ordinary pictures have a few dozen, the largest some thousand.
 */
const MAX_PIECES = 10_000;

function stripPng(input: Buffer): Buffer | null {
  const parts = [input.subarray(0, PNG_SIGNATURE_BYTES)];
  let at = PNG_SIGNATURE_BYTES;
  for (let piece = 0; piece < MAX_PIECES && at + PNG_CHUNK_FRAME_BYTES <= input.length; piece++) {
    const end = at + PNG_CHUNK_FRAME_BYTES + input.readUInt32BE(at);
    if (end > input.length) {
      return null;
    }
    const type = input.toString('latin1', at + 4, at + 8);
    if (PNG_CHUNKS.has(type)) {
      parts.push(input.subarray(at, end));
    }
    if (type === 'IEND') {
      return Buffer.concat(parts);
    }
    at = end;
  }
  return null;
}

/** The segment as it stays in the copy, or null when it has nothing to do with how it looks. */
function keepSegment(marker: number, segment: Buffer): Buffer | null {
  const data = segment.subarray(4);
  const starts = (label: string): boolean => data.toString('latin1', 0, label.length) === label;
  if (marker === JPEG_JFIF && starts('JFIF\0') && data.length >= JFIF_HEADER_BYTES) {
    /* Without the small second picture that this header can hold. */
    const header = Buffer.from(segment.subarray(0, 4 + JFIF_HEADER_BYTES));
    header.writeUInt16BE(2 + JFIF_HEADER_BYTES, 2);
    header.writeUInt16BE(0, header.length - 2);
    return header;
  }
  const isKept =
    marker === JPEG_SCAN ||
    JPEG_TABLES.has(marker) ||
    (marker === JPEG_ICC && starts('ICC_PROFILE\0')) ||
    (marker === JPEG_ADOBE && starts('Adobe'));
  return isKept ? segment : null;
}

/** The byte that names the marker at `at`, behind any number of FF that fill up the space. */
function skipFill(input: Buffer, at: number): number {
  let next = at + 1;
  while (input[next] === 0xff) {
    next += 1;
  }
  return next;
}

/** Where the marker after the picture data at `from` begins. Stuffed bytes and restarts are data. */
function endOfScan(input: Buffer, from: number): number {
  let at = from;
  while (at < input.length) {
    if (input[at] !== 0xff) {
      at += 1;
      continue;
    }
    const next = skipFill(input, at);
    const isData = input[next] === 0x00 || (input[next] >= 0xd0 && input[next] <= 0xd7);
    if (!isData) {
      return next < input.length ? at : -1;
    }
    at = next + 1;
  }
  return -1;
}

function stripJpeg(input: Buffer): Buffer | null {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== JPEG_START) {
    return null;
  }
  const parts = [input.subarray(0, 2)];
  let at = 2;
  for (let piece = 0; piece < MAX_PIECES; piece++) {
    if (input[at] !== 0xff) {
      return null;
    }
    at = skipFill(input, at) - 1;
    const marker = input[at + 1];
    if (marker === JPEG_END) {
      parts.push(input.subarray(at, at + 2));
      return Buffer.concat(parts);
    }
    /* Markers below C0 and D0 to D8 have no length and no place between segments. */
    if (at + 4 > input.length || marker < 0xc0 || (marker >= 0xd0 && marker <= JPEG_START)) {
      return null;
    }
    const length = input.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > input.length) {
      return null;
    }
    const kept = keepSegment(marker, input.subarray(at, end));
    if (kept) {
      parts.push(kept);
    }
    at = end;
    if (marker === JPEG_SCAN) {
      at = endOfScan(input, end);
      if (at === -1) {
        return null;
      }
      parts.push(input.subarray(end, at));
    }
  }
  return null;
}

/**
 * A copy of a PNG or JPEG with nothing but the picture: no place, camera, text, thumbnail or second
 * picture, and nothing behind its end. The picture data is copied as it is, so no pixel changes.
 * Returns null when the bytes do not follow the format; the caller then has to encode it anew.
 */
export function stripMetadata(input: Buffer, format: 'png' | 'jpeg'): Buffer | null {
  return format === 'png' ? stripPng(input) : stripJpeg(input);
}
