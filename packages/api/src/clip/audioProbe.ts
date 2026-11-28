/**
 * Reads what an audio file is from its first bytes and how long it plays from its own structure.
 * Nothing here trusts a claimed name, mime or a client-sent length. (`probe.ts` is the render
 * service's diagnostics, not an audio reader.)
 */

export type AudioKind = {
  mime: 'audio/mpeg' | 'audio/wav' | 'audio/ogg' | 'audio/webm' | 'audio/mp4';
  ext: 'mp3' | 'wav' | 'ogg' | 'webm' | 'm4a';
};

const MP4_BRANDS = new Set(['M4A ', 'M4B ', 'mp42', 'isom', 'iso2', 'mp41']);

/** MPEG audio frame header at `at`: its length in bytes and its duration in samples, or null. */
function mpegFrame(
  buffer: Buffer,
  at: number,
): { length: number; samples: number; rate: number } | null {
  if (at + 4 > buffer.length || buffer[at] !== 0xff || (buffer[at + 1] & 0xe0) !== 0xe0) {
    return null;
  }
  const versionBits = (buffer[at + 1] >> 3) & 3;
  const layerBits = (buffer[at + 1] >> 1) & 3;
  const bitrateIndex = (buffer[at + 2] >> 4) & 15;
  const rateIndex = (buffer[at + 2] >> 2) & 3;
  const padding = (buffer[at + 2] >> 1) & 1;
  if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
    return null;
  }
  const v1 = versionBits === 3;
  const layer = 4 - layerBits;
  const rate = [44100, 48000, 32000][rateIndex] / (v1 ? 1 : versionBits === 2 ? 2 : 4);
  const bitrates =
    layer === 1
      ? v1
        ? [32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448]
        : [32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]
      : layer === 2
        ? v1
          ? [32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384]
          : [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
        : v1
          ? [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
          : [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const bitrate = bitrates[bitrateIndex - 1] * 1000;
  if (layer === 1) {
    return { length: (Math.floor((12 * bitrate) / rate) + padding) * 4, samples: 384, rate };
  }
  const samples = layer === 3 && !v1 ? 576 : 1152;
  const length = Math.floor(((samples / 8) * bitrate) / rate) + padding;
  return { length, samples, rate };
}

/** Where the MPEG audio starts: after an ID3v2 tag when there is one. */
function mpegStart(buffer: Buffer): number {
  if (buffer.length > 10 && buffer.subarray(0, 3).toString('latin1') === 'ID3') {
    const size =
      ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    return 10 + size + (buffer[5] & 0x10 ? 10 : 0);
  }
  return 0;
}

/** The container the first bytes say this is; null when it is none of the supported ones. */
export function sniffAudio(buffer: Buffer): AudioKind | null {
  if (buffer.length < 16) {
    return null;
  }
  if (
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WAVE'
  ) {
    return { mime: 'audio/wav', ext: 'wav' };
  }
  if (buffer.subarray(0, 4).toString('latin1') === 'OggS') {
    return { mime: 'audio/ogg', ext: 'ogg' };
  }
  if (buffer.readUInt32BE(0) === 0x1a45dfa3) {
    /** EBML header: only the `webm` doctype (MediaRecorder's), not any Matroska file */
    return buffer.subarray(0, 64).includes('webm') ? { mime: 'audio/webm', ext: 'webm' } : null;
  }
  if (
    buffer.subarray(4, 8).toString('latin1') === 'ftyp' &&
    MP4_BRANDS.has(buffer.subarray(8, 12).toString('latin1'))
  ) {
    return { mime: 'audio/mp4', ext: 'm4a' };
  }
  const start = mpegStart(buffer);
  if (mpegFrame(buffer, start)) {
    return { mime: 'audio/mpeg', ext: 'mp3' };
  }
  return null;
}

function mp3Seconds(buffer: Buffer): number | null {
  let at = mpegStart(buffer);
  let seconds = 0;
  let frames = 0;
  let skipped = 0;
  while (at + 4 <= buffer.length) {
    const frame = mpegFrame(buffer, at);
    if (!frame) {
      /** Trailing tags or junk: look for the next frame for a bounded stretch, else stop */
      at += 1;
      skipped += 1;
      if (skipped > 4096) {
        break;
      }
      continue;
    }
    skipped = 0;
    seconds += frame.samples / frame.rate;
    frames += 1;
    at += frame.length;
  }
  return frames >= 3 ? seconds : null;
}

function wavSeconds(buffer: Buffer): number | null {
  let at = 12;
  let byteRate = 0;
  while (at + 8 <= buffer.length) {
    const id = buffer.subarray(at, at + 4).toString('latin1');
    const size = buffer.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 20 <= buffer.length) {
      byteRate = buffer.readUInt32LE(at + 16);
    } else if (id === 'data') {
      /** A streamed file may carry a size of 0 or 0xFFFFFFFF: use what is there */
      const bytes = size === 0 || size === 0xffffffff ? buffer.length - at - 8 : Math.min(size, buffer.length - at - 8);
      return byteRate > 0 ? bytes / byteRate : null;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

function oggSeconds(buffer: Buffer): number | null {
  const head = buffer.subarray(0, Math.min(buffer.length, 512));
  let rate = 0;
  let preSkip = 0;
  const opus = head.indexOf('OpusHead');
  const vorbis = head.indexOf('\x01vorbis', 0, 'latin1');
  if (opus >= 0 && opus + 12 <= head.length) {
    rate = 48000;
    preSkip = head.readUInt16LE(opus + 10);
  } else if (vorbis >= 0 && vorbis + 16 <= head.length) {
    rate = head.readUInt32LE(vorbis + 12);
  }
  const last = buffer.lastIndexOf('OggS');
  if (rate <= 0 || last < 0 || last + 14 > buffer.length) {
    return null;
  }
  const low = buffer.readUInt32LE(last + 6);
  const high = buffer.readUInt32LE(last + 10);
  /** All ones means "no position" */
  if (low === 0xffffffff && high === 0xffffffff) {
    return null;
  }
  const samples = high * 2 ** 32 + low - preSkip;
  return samples > 0 ? samples / rate : null;
}

/** EBML element ids that only wrap others: their content is read in place, so unknown sizes work. */
const EBML_CONTAINERS = new Set([0x18538067, 0x1549a966, 0x1f43b675, 0xa0]);

function webmSeconds(buffer: Buffer): number | null {
  let at = 0;
  let scale = 1_000_000;
  let declared: number | undefined;
  let cluster = 0;
  let lastTick = 0;
  let steps = 0;
  while (at < buffer.length && steps < 2_000_000) {
    steps += 1;
    const first = buffer[at];
    const idLength = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
    if (idLength === 0 || at + idLength >= buffer.length) {
      return null;
    }
    const id = buffer.readUIntBE(at, idLength);
    const sizeAt = at + idLength;
    const lead = buffer[sizeAt];
    let sizeLength = 1;
    while (sizeLength <= 8 && !(lead & (0x80 >> (sizeLength - 1)))) {
      sizeLength += 1;
    }
    if (sizeLength > 8 || sizeAt + sizeLength > buffer.length) {
      return null;
    }
    const unknown = Array.from(buffer.subarray(sizeAt, sizeAt + sizeLength)).every(
      (byte, index) => (index === 0 ? byte === (0xff >> (sizeLength - 1)) : byte === 0xff),
    );
    let size = lead & (0xff >> sizeLength);
    for (let index = 1; index < sizeLength; index += 1) {
      size = size * 256 + buffer[sizeAt + index];
    }
    const body = sizeAt + sizeLength;
    if (EBML_CONTAINERS.has(id)) {
      at = body;
      continue;
    }
    if (unknown || body + size > buffer.length + 8) {
      return null;
    }
    const end = Math.min(buffer.length, body + size);
    if (id === 0x2ad7b1 && size > 0 && size <= 6) {
      scale = buffer.readUIntBE(body, size);
    } else if (id === 0x4489 && (size === 4 || size === 8)) {
      declared = size === 4 ? buffer.readFloatBE(body) : buffer.readDoubleBE(body);
    } else if (id === 0xe7 && size > 0 && size <= 6) {
      cluster = buffer.readUIntBE(body, size);
      lastTick = Math.max(lastTick, cluster);
    } else if ((id === 0xa3 || id === 0xa1) && size >= 4) {
      /** Block: track number (vint), signed 16-bit timecode relative to the cluster, flags */
      const trackLength = buffer[body] >= 0x80 ? 1 : 2;
      if (body + trackLength + 2 <= end) {
        lastTick = Math.max(lastTick, cluster + buffer.readInt16BE(body + trackLength));
      }
    }
    at = end;
  }
  const seconds = declared != null ? (declared * scale) / 1e9 : ((lastTick + 20) * scale) / 1e9;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function m4aSeconds(buffer: Buffer): number | null {
  /** Walks boxes at `from..to`, finding `path` of nested box names, and reads the `mvhd` there. */
  const walk = (from: number, to: number, depth: number): number | null => {
    let at = from;
    while (at + 8 <= to) {
      let size = buffer.readUInt32BE(at);
      const name = buffer.subarray(at + 4, at + 8).toString('latin1');
      let header = 8;
      if (size === 1 && at + 16 <= to) {
        size = Number(buffer.readBigUInt64BE(at + 8));
        header = 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < header || at + size > to) {
        return null;
      }
      if (name === 'moov' && depth === 0) {
        return walk(at + header, at + size, 1);
      }
      if (name === 'mvhd' && depth === 1) {
        const version = buffer[at + header];
        const body = at + header + 4;
        if (version === 1 && body + 28 <= to) {
          const scale = buffer.readUInt32BE(body + 16);
          const length = Number(buffer.readBigUInt64BE(body + 20));
          return scale > 0 ? length / scale : null;
        }
        if (version === 0 && body + 16 <= to) {
          const scale = buffer.readUInt32BE(body + 8);
          return scale > 0 ? buffer.readUInt32BE(body + 12) / scale : null;
        }
        return null;
      }
      at += size;
    }
    return null;
  };
  return walk(0, buffer.length, 0);
}

/** How long the audio plays, in seconds, read from the file; null when it cannot be told. */
export function audioSeconds(buffer: Buffer, kind: AudioKind): number | null {
  try {
    const seconds = {
      'audio/mpeg': mp3Seconds,
      'audio/wav': wavSeconds,
      'audio/ogg': oggSeconds,
      'audio/webm': webmSeconds,
      'audio/mp4': m4aSeconds,
    }[kind.mime](buffer);
    return seconds != null && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}
