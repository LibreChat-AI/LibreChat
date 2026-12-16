import yauzl from 'yauzl';
import { logger } from '@librechat/data-schemas';
import { DEFAULT_PPTX_METAFILE_LIMITS } from 'librechat-data-provider';
import type { TPptxMetafileConfig } from 'librechat-data-provider';

/* Browsers cannot decode EMF/WMF, so pptx-preview's `<img>` for them is
 * broken. We convert on the server and let the iframe swap them in. */
const METAFILE_NAME = /^ppt\/media\/image[^/]*\.(emf|wmf)$/i;

export interface MetafileSessionOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxIdleWorkers?: number;
  idleWorkerMs?: number;
}

export interface MetafileConverterSession {
  toSvg(bytes: ArrayBuffer, options: MetafileConvertOptions): Promise<string | null>;
  close(): Promise<void>;
  /** False once the session's process exited/crashed and needs replacement before the next entry. */
  readonly alive?: boolean;
}

export interface MetafileConvertOptions {
  idPrefix: string;
  maxRecords: number;
  maxCanvasDimension: number;
  maxSvgBytes?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  maxIdleWorkers?: number;
  idleWorkerMs?: number;
}

/** Caller-supplied EMF/WMF-to-SVG converter interface. */
export interface MetafileConverter {
  toSvg(bytes: ArrayBuffer, options: MetafileConvertOptions): Promise<string | null>;
  /**
   * Optional per-extraction session acquisition bounded separately by `maxStartupMs`
   * so cold runtime startup is excluded from `maxConvertMs` even when idle retention
   * is disabled or multiple extractions run concurrently.
   */
  openSession?(options?: MetafileSessionOptions): Promise<MetafileConverterSession | null>;
}

export interface ResolvedPptxMetafileLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxRecords: number;
  maxCanvasDimension: number;
  maxSvgBytes: number;
  maxTotalSvgBytes: number;
  maxConvertMs: number;
  maxStartupMs: number;
  maxIdleWorkers: number;
  idleWorkerMs: number;
}

export interface ExtractPptxMetafileOptions {
  converter: MetafileConverter;
  limits?: TPptxMetafileConfig;
  now?: () => number;
}

/** Resolve optional deployment limits against safe built-in defaults. */
export function resolvePptxMetafileLimits(
  limits?: TPptxMetafileConfig,
): ResolvedPptxMetafileLimits {
  return {
    maxEntries: limits?.maxEntries ?? DEFAULT_PPTX_METAFILE_LIMITS.maxEntries,
    maxEntryBytes: limits?.maxEntryBytes ?? DEFAULT_PPTX_METAFILE_LIMITS.maxEntryBytes,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_PPTX_METAFILE_LIMITS.maxTotalBytes,
    maxRecords: limits?.maxRecords ?? DEFAULT_PPTX_METAFILE_LIMITS.maxRecords,
    maxCanvasDimension:
      limits?.maxCanvasDimension ?? DEFAULT_PPTX_METAFILE_LIMITS.maxCanvasDimension,
    maxSvgBytes: limits?.maxSvgBytes ?? DEFAULT_PPTX_METAFILE_LIMITS.maxSvgBytes,
    maxTotalSvgBytes: limits?.maxTotalSvgBytes ?? DEFAULT_PPTX_METAFILE_LIMITS.maxTotalSvgBytes,
    maxConvertMs: limits?.maxConvertMs ?? DEFAULT_PPTX_METAFILE_LIMITS.maxConvertMs,
    maxStartupMs: limits?.maxStartupMs ?? DEFAULT_PPTX_METAFILE_LIMITS.maxStartupMs,
    maxIdleWorkers: limits?.maxIdleWorkers ?? DEFAULT_PPTX_METAFILE_LIMITS.maxIdleWorkers,
    idleWorkerMs: limits?.idleWorkerMs ?? DEFAULT_PPTX_METAFILE_LIMITS.idleWorkerMs,
  };
}

/** True when a ZIP entry name is a PPTX media metafile pptx-preview will load. */
export function isPptxMetafileEntry(fileName: string): boolean {
  return !/\/$/.test(fileName) && METAFILE_NAME.test(fileName);
}

/** FNV-1a 32-bit over UTF-16 code units; must match `METAFILE_KEY_JS`. */
export function metafileKey(base64: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < base64.length; i++) {
    h ^= base64.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16) + ':' + base64.length;
}

/** Same algorithm as `metafileKey`, as ES5 source for the iframe bootstrap. */
export const METAFILE_KEY_JS =
  'function(s){var h=0x811c9dc5;for(var i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0}return h.toString(16)+":"+s.length}';

function readEntryBuffer(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxBytes: number,
): Promise<{ bytes: Buffer | null; readBytes: number }> {
  return new Promise((resolve) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        return resolve({ bytes: null, readBytes: 0 });
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const finish = (bytes: Buffer | null) => {
        if (done) {
          return;
        }
        done = true;
        resolve({ bytes, readBytes: total });
      };
      stream.on('data', (chunk: Buffer) => {
        if (done) {
          return;
        }
        total += chunk.byteLength;
        if (total > maxBytes) {
          stream.destroy();
          finish(null);
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => finish(Buffer.concat(chunks)));
      stream.on('error', () => finish(null));
    });
  });
}

/** True when the EMF/WMF record chain is walkable and has at most `maxRecords`. */
export function withinRecordBudget(
  b: Buffer,
  maxRecords: number = DEFAULT_PPTX_METAFILE_LIMITS.maxRecords,
): boolean {
  const isEmf = b.length >= 44 && b.readUInt32LE(0) === 1 && b.readUInt32LE(40) === 0x464d4520;
  let offset = 0;
  if (!isEmf) {
    if (b.length >= 4 && b.readUInt32LE(0) === 0x9ac6cdd7) {
      offset = 22; /* placeable header */
    }
    offset += 18; /* standard WMF header */
  }
  const minRecordBytes = isEmf ? 8 : 6;
  let count = 0;
  while (offset + minRecordBytes <= b.length) {
    const size = isEmf ? b.readUInt32LE(offset + 4) : b.readUInt32LE(offset) * 2;
    if (++count > maxRecords) {
      return false;
    }
    if (size < minRecordBytes) {
      break;
    }
    offset += size;
  }
  return true;
}

async function openConverterSession(
  converter: MetafileConverter,
  limits: ResolvedPptxMetafileLimits,
  timeoutMs: number,
): Promise<MetafileConverterSession | null> {
  if (!converter.openSession) {
    return null;
  }
  if (timeoutMs <= 0) {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const controller = new AbortController();
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
    });
    const openPromise = Promise.resolve()
      .then(() =>
        converter.openSession!({
          timeoutMs,
          signal: controller.signal,
          maxIdleWorkers: limits.maxIdleWorkers,
          idleWorkerMs: limits.idleWorkerMs,
        }),
      )
      .then((session) => {
        if (timedOut && session) {
          void session.close().catch(() => undefined);
          return null;
        }
        return session;
      })
      .catch((err) => {
        logger.debug(`[pptx] metafile converter startup failed: ${(err as Error).message}`);
        return null;
      });
    const session = await Promise.race([openPromise, timeoutPromise]);
    if (timedOut) {
      logger.debug('[pptx] skipping metafiles after exceeding converter startup budget');
      return null;
    }
    return session;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function convertToDataUri(
  bytes: Buffer,
  index: number,
  converter: Pick<MetafileConverter, 'toSvg'>,
  limits: ResolvedPptxMetafileLimits,
  remainingMs: number,
): Promise<{ uri: string | null; timedOut: boolean }> {
  if (remainingMs <= 0) {
    return { uri: null, timedOut: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const controller = new AbortController();
  try {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve(null);
      }, remainingMs);
      timer.unref?.();
    });
    const conversionPromise = Promise.resolve()
      .then(() =>
        converter.toSvg(ab as ArrayBuffer, {
          idPrefix: `lc-mf${index}-`,
          maxRecords: limits.maxRecords,
          maxCanvasDimension: limits.maxCanvasDimension,
          maxSvgBytes: limits.maxSvgBytes,
          timeoutMs: remainingMs,
          signal: controller.signal,
          startupTimeoutMs: limits.maxStartupMs,
          maxIdleWorkers: limits.maxIdleWorkers,
          idleWorkerMs: limits.idleWorkerMs,
        }),
      )
      .catch((err) => {
        logger.debug(`[pptx] skipping unconvertible metafile: ${(err as Error).message}`);
        return null;
      });
    const svg = await Promise.race([conversionPromise, timeoutPromise]);
    if (timedOut) {
      logger.debug('[pptx] skipping metafile after exceeding conversion time budget');
      return { uri: null, timedOut: true };
    }
    const svgBytes = svg ? Buffer.from(svg, 'utf-8') : null;
    if (!svgBytes || svgBytes.length > limits.maxSvgBytes) {
      return { uri: null, timedOut: false };
    }
    return { uri: 'data:image/svg+xml;base64,' + svgBytes.toString('base64'), timedOut: false };
  } catch (err) {
    logger.debug(`[pptx] skipping unconvertible metafile: ${(err as Error).message}`);
    return { uri: null, timedOut: false };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Convert the EMF/WMF media of a PPTX to SVG data URIs, keyed by
 * `metafileKey` of the entry's base64 (what pptx-preview puts in `img.src`).
 * Never rejects; unreadable zips and corrupt metafiles yield fewer entries.
 */
export function extractPptxMetafileSvgs(
  buffer: Buffer,
  options: ExtractPptxMetafileOptions,
): Promise<Record<string, string>> {
  const limits = resolvePptxMetafileLimits(options.limits);
  if (limits.maxEntries <= 0 || limits.maxConvertMs <= 0) {
    return Promise.resolve({});
  }
  const { converter } = options;
  const now = options.now ?? Date.now;

  return new Promise((resolve) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        return resolve({});
      }
      const result: Record<string, string> = {};
      let considered = 0;
      let totalSvgBytes = 0;
      let totalMetafileBytes = 0;
      let startupSpentMs = 0;
      let session: MetafileConverterSession | null = null;
      let startedAt: number | undefined;
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          zipfile.close();
        } catch {
          /* best-effort, as in extractPptxSlideXml */
        }
        const activeSession = session;
        session = null;
        if (activeSession) {
          void activeSession
            .close()
            .catch(() => undefined)
            .finally(() => resolve(result));
          return;
        }
        resolve(result);
      };

      zipfile.on('entry', async (entry: yauzl.Entry) => {
        try {
          if (
            isPptxMetafileEntry(entry.fileName) &&
            considered < limits.maxEntries &&
            entry.uncompressedSize <= limits.maxEntryBytes
          ) {
            const remainingBytes = limits.maxTotalBytes - totalMetafileBytes;
            if (
              remainingBytes <= 0 ||
              (startedAt !== undefined && limits.maxConvertMs - (now() - startedAt) <= 0)
            ) {
              return finish();
            }
            const index = considered++;
            const maxEntryBytes = Math.min(limits.maxEntryBytes, remainingBytes);
            const { bytes, readBytes } = await readEntryBuffer(zipfile, entry, maxEntryBytes);
            if (settled) {
              return;
            }
            totalMetafileBytes += readBytes;
            if (totalMetafileBytes > limits.maxTotalBytes) {
              return finish();
            }
            if (bytes) {
              if (!withinRecordBudget(bytes, limits.maxRecords)) {
                logger.debug('[pptx] skipping metafile over the record budget');
              } else {
                if (converter.openSession && (!session || session.alive === false)) {
                  const startupRemainingMs = limits.maxStartupMs - startupSpentMs;
                  if (startupRemainingMs <= 0) {
                    return finish();
                  }
                  const startupBegin = now();
                  if (session) {
                    const deadSession = session;
                    session = null;
                    await deadSession.close().catch(() => undefined);
                    if (settled) {
                      return;
                    }
                  }
                  const opened = await openConverterSession(converter, limits, startupRemainingMs);
                  const startupElapsed = Math.max(0, now() - startupBegin);
                  startupSpentMs += startupElapsed;
                  if (settled) {
                    if (opened) {
                      void opened.close().catch(() => undefined);
                    }
                    return;
                  }
                  if (!opened) {
                    return finish();
                  }
                  session = opened;
                  if (startedAt === undefined) {
                    startedAt = now();
                  } else {
                    startedAt += startupElapsed;
                  }
                } else if (startedAt === undefined) {
                  startedAt = now();
                }
                const convertRemainingMs = limits.maxConvertMs - (now() - startedAt!);
                const { uri, timedOut } = await convertToDataUri(
                  bytes,
                  index,
                  session ?? converter,
                  limits,
                  convertRemainingMs,
                );
                if (timedOut) {
                  return finish();
                }
                if (uri && totalSvgBytes + uri.length <= limits.maxTotalSvgBytes) {
                  totalSvgBytes += uri.length;
                  result[metafileKey(bytes.toString('base64'))] = uri;
                }
              }
            }
          }
        } catch (e) {
          logger.debug(`[pptx] metafile extraction error: ${(e as Error).message}`);
        }
        if (!settled) {
          zipfile.readEntry();
        }
      });
      zipfile.on('end', finish);
      zipfile.on('error', finish);
      zipfile.readEntry();
    });
  });
}
