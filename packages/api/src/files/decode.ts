import { UnsupportedTextEncodingError } from './upload/errors';

export interface DecodeTextOptions {
  /** Allow single-byte Windows-1252 / Latin-1 fallback when strict UTF-8 fails. Default: true. */
  allowWindows1252?: boolean;
}

const UTF16_SAMPLE_BYTES = 4096;
const BINARY_CONTROL_THRESHOLD = 0.1;

/**
 * Unassigned byte values in Windows-1252 (C1 control positions).
 * Legitimate Windows-1252 / ISO-8859-1 text does not use these bytes, while binary
 * payloads and several non-Latin multi-byte encodings (e.g. Shift-JIS 0x81) frequently do.
 */
const UNASSIGNED_WIN1252 = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

function isDisallowedControlCode(code: number): boolean {
  if (code === 0x7f) {
    return true;
  }
  if (code >= 0x20) {
    return false;
  }
  return (
    code !== 0x09 && // TAB
    code !== 0x0a && // LF
    code !== 0x0c && // FF
    code !== 0x0d && // CR
    code !== 0x1b // ESC (e.g. ANSI logs)
  );
}

function isValidWindows1252Bytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (isDisallowedControlCode(byte) || UNASSIGNED_WIN1252.has(byte)) {
      return false;
    }
  }
  return true;
}

function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x80 && isDisallowedControlCode(code)) || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function hasExcessiveControlChars(text: string): boolean {
  if (text.length === 0) {
    return false;
  }
  let controls = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80 && isDisallowedControlCode(code)) {
      controls++;
    }
  }
  return controls / text.length > BINARY_CONTROL_THRESHOLD;
}

function decodeStrict(bytes: Uint8Array, encoding: 'utf-8' | 'utf-16le' | 'utf-16be'): string {
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new UnsupportedTextEncodingError(`invalid ${encoding.toUpperCase()} byte sequence.`);
  }
  if (text.includes('\u0000')) {
    throw new UnsupportedTextEncodingError('file contains NUL bytes and is not valid plain text.');
  }
  if (hasExcessiveControlChars(text)) {
    throw new UnsupportedTextEncodingError('unsupported or unreadable text encoding.');
  }
  return text;
}

/**
 * Detects BOMless UTF-16 LE / BE by inspecting alternating NUL byte patterns in a prefix sample.
 * Only called when the buffer has no BOM, has even length, and contains at least one NUL byte.
 */
function detectBomlessUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length < 4 || bytes.length % 2 !== 0) {
    return null;
  }
  const sampleLen = Math.min(bytes.length, UTF16_SAMPLE_BYTES);
  const pairs = sampleLen / 2;
  let evenNulls = 0;
  let oddNulls = 0;

  for (let i = 0; i < sampleLen; i += 2) {
    if (bytes[i] === 0) {
      evenNulls++;
    }
    if (bytes[i + 1] === 0) {
      oddNulls++;
    }
  }

  if (oddNulls >= 2 && oddNulls / pairs >= 0.25 && evenNulls / pairs <= 0.05) {
    return 'utf-16le';
  }
  if (evenNulls >= 2 && evenNulls / pairs >= 0.25 && oddNulls / pairs <= 0.05) {
    return 'utf-16be';
  }
  return null;
}

/**
 * Decodes raw file bytes into a Unicode string for native text extraction.
 *
 * Resolution order:
 * 1. Explicit BOM: rejects UTF-32 (checked before UTF-16 LE so `FF FE 00 00` is not misread);
 *    decodes UTF-8 BOM, UTF-16 LE BOM, and UTF-16 BE BOM strictly and strips the BOM.
 * 2. NUL-byte buffers without a BOM: detects BOMless UTF-16 LE/BE and decodes strictly,
 *    or rejects binary/corrupt payloads.
 * 3. Strict UTF-8.
 * 4. Optional Windows-1252 / Latin-1 fallback when every byte is valid printable text;
 *    otherwise throws `UnsupportedTextEncodingError`.
 */
export function decodeTextBuffer(bytes: Uint8Array, options: DecodeTextOptions = {}): string {
  const { allowWindows1252 = true } = options;
  if (bytes.length === 0) {
    return '';
  }

  // Check 4-byte UTF-32 BOMs before 2-byte UTF-16 LE BOM (`FF FE 00 00` starts with `FF FE`).
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) ||
      (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00))
  ) {
    throw new UnsupportedTextEncodingError('UTF-32 encoding is not supported.');
  }

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return decodeStrict(bytes, 'utf-8');
  }

  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeStrict(bytes, 'utf-16le');
  }

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeStrict(bytes, 'utf-16be');
  }

  if (bytes.includes(0)) {
    const utf16 = detectBomlessUtf16(bytes);
    if (utf16 == null) {
      throw new UnsupportedTextEncodingError(
        'file contains NUL bytes and is not valid plain text.',
      );
    }
    const text = decodeStrict(bytes, utf16);
    if (hasDisallowedControlChars(text)) {
      throw new UnsupportedTextEncodingError('unsupported or unreadable text encoding.');
    }
    return text;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (hasExcessiveControlChars(text)) {
      throw new UnsupportedTextEncodingError('unsupported or unreadable text encoding.');
    }
    return text;
  } catch (error) {
    if (error instanceof UnsupportedTextEncodingError) {
      throw error;
    }
    // Fall through to Windows-1252 / Latin-1 check.
  }

  if (!allowWindows1252 || !isValidWindows1252Bytes(bytes)) {
    throw new UnsupportedTextEncodingError('unsupported or unreadable text encoding.');
  }

  return new TextDecoder('windows-1252').decode(bytes);
}

/** Non-throwing variant of `decodeTextBuffer` for callers that treat unreadable bytes as opaque. */
export function tryDecodeTextBuffer(
  bytes: Uint8Array,
  options: DecodeTextOptions = {},
): string | null {
  try {
    return decodeTextBuffer(bytes, options);
  } catch {
    return null;
  }
}
