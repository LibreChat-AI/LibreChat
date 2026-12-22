import yauzl from 'yauzl';
import { crc32 } from 'node:zlib';
import { open } from 'node:fs/promises';
import type { ConversationImportLimits } from 'librechat-data-provider';
import type { Readable } from 'node:stream';
import { ZipBombError } from '~/files/documents/zipSafety';

export class InvalidExport extends Error {}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkSize(bytes: number, limit: number) {
  if (bytes > limit) {
    throw new ZipBombError('Conversation export exceeds size limits');
  }
}

/** Limit JSON structure before allocating the object graph or traversing message trees. */
export function parse(bytes: Buffer, limits: ConversationImportLimits): unknown {
  let quoted = false;
  let depth = 0;
  let nodes = 0;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    if (quoted && ch === 92) {
      i++;
    } else if (ch === 34) {
      quoted = !quoted;
    } else if (!quoted) {
      if (ch === 91 || ch === 123) {
        depth++;
        nodes++;
      } else if (ch === 93 || ch === 125) {
        depth--;
      } else if (ch === 44) {
        nodes++;
      }
      if (depth > limits.maxDepth || nodes > limits.maxNodes) {
        throw new ZipBombError('Conversation export is too complex');
      }
    }
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new InvalidExport();
  }
}

export async function read(stream: Readable, limit: number, signal?: AbortSignal): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    size += chunk.length;
    checkSize(size, limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function index(zip: yauzl.ZipFile, limits: ConversationImportLimits, signal: AbortSignal) {
  return new Promise<Map<string, yauzl.Entry>>((resolve, reject) => {
    const entries = new Map<string, yauzl.Entry>();
    let total = 0;
    let count = 0;
    zip.once('error', reject);
    zip.once('end', () => resolve(entries));
    zip.on('entry', (entry: yauzl.Entry) => {
      try {
        signal.throwIfAborted();
        checkSize(++count, limits.maxEntries);
        checkSize(entry.uncompressedSize, limits.maxEntryBytes);
        total += entry.uncompressedSize;
        checkSize(total, limits.maxTotalBytes);
        // Names are lookup keys only. Never copy them into a filesystem path.
        const name = entry.fileName;
        if (
          entries.has(name) ||
          name.includes('\0') ||
          entry.isEncrypted() ||
          yauzl.validateFileName(name) ||
          name.split('/').includes('.')
        ) {
          throw new InvalidExport();
        }
        entries.set(name, entry);
        zip.readEntry();
      } catch (error) {
        reject(error);
      }
    });
    checkSize(zip.entryCount, limits.maxEntries);
    zip.readEntry();
  });
}

function shards(names: string[], manifest: unknown, root: string): string[] {
  if (manifest !== undefined) {
    if (!record(manifest) || !record(manifest.logical_files)) {
      throw new InvalidExport();
    }
    const group = manifest.logical_files['conversations.json'];
    if (!record(group) || !Array.isArray(group.files) || !group.files.length) {
      throw new InvalidExport();
    }
    const files = group.files.map((file: unknown) => {
      if (typeof file !== 'string') {
        throw new InvalidExport();
      }
      return root + file;
    });
    if (new Set(files).size !== files.length) {
      throw new InvalidExport();
    }
    return files;
  }
  const numbered = names.filter((name) => /(^|\/)conversations-\d+\.json$/i.test(name));
  if (numbered.length) {
    return numbered.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  }
  const known = names.filter((name) =>
    /(^|\/)(conversations|prod-grok-backend)\.json$/i.test(name),
  );
  const candidates = known.length ? known : names.filter((name) => /\.json$/i.test(name));
  if (candidates.length !== 1) {
    throw new InvalidExport();
  }
  return candidates;
}

export interface ExportSource {
  path: string;
  limits: ConversationImportLimits;
  signal: AbortSignal;
}

export interface Archive {
  signal: AbortSignal;
  shards(): AsyncGenerator<unknown>;
  asset(id: string): { name: string; size: number; read(): Promise<Buffer> } | undefined;
  close(): Promise<void>;
}

/** Reuse the same handle across preview and confirmation. No archive entry is extracted. */
export async function openExport({ path, limits, signal }: ExportSource): Promise<Archive> {
  signal.throwIfAborted();
  const file = await open(path, 'r');
  const signature = Buffer.alloc(4);
  try {
    await file.read(signature, 0, signature.length, 0);
  } catch (error) {
    await file.close();
    throw error;
  }
  if (signature.readUInt32LE() !== 0x04034b50) {
    return {
      signal,
      async *shards() {
        const stream = file.createReadStream({ start: 0, autoClose: false });
        yield parse(
          await read(stream, Math.min(limits.maxTotalBytes, limits.maxEntryBytes), signal),
          limits,
        );
      },
      asset: () => undefined,
      close: () => file.close(),
    };
  }
  await file.close();
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(
      path,
      { lazyEntries: true, autoClose: false, strictFileNames: true },
      (error, value) => (error ? reject(new InvalidExport()) : resolve(value)),
    );
  });
  try {
    const entries = await index(zip, limits, signal);
    const names = [...entries.keys()];
    let remaining = limits.maxTotalBytes;
    async function bytes(entry: yauzl.Entry) {
      signal.throwIfAborted();
      try {
        const stream = await new Promise<Readable>((resolve, reject) => {
          zip.openReadStream(entry, (err, input) => (err ? reject(err) : resolve(input)));
        });
        const buffer = await read(stream, Math.min(remaining, limits.maxEntryBytes), signal);
        if (crc32(buffer) !== entry.crc32) {
          throw new InvalidExport();
        }
        remaining -= buffer.length;
        return buffer;
      } catch (error) {
        if (error instanceof ZipBombError || signal.aborted) {
          throw error;
        }
        throw new InvalidExport();
      }
    }
    async function json(name: string) {
      const entry = entries.get(name);
      if (!entry || !/\.json$/i.test(name)) {
        throw new InvalidExport();
      }
      return parse(await bytes(entry), limits);
    }
    const manifests = names.filter((name) => /(^|\/)export_manifest\.json$/.test(name));
    if (manifests.length > 1) {
      throw new InvalidExport();
    }
    const manifest = manifests[0];
    const files = shards(
      names,
      manifest && (await json(manifest)),
      manifest?.slice(0, -'export_manifest.json'.length) ?? '',
    );
    if (files.some((name) => !entries.has(name) || !/\.json$/i.test(name))) {
      throw new InvalidExport();
    }
    const budget = remaining;
    let directory = '';
    return {
      signal,
      async *shards() {
        remaining = budget;
        for (const name of files) {
          directory = name.slice(0, name.lastIndexOf('/') + 1);
          yield await json(name);
        }
      },
      asset(id) {
        const entry = entries.get(directory + id + '.dat') ?? entries.get(id + '.dat');
        return entry
          ? { name: entry.fileName, size: entry.uncompressedSize, read: () => bytes(entry) }
          : undefined;
      },
      async close() {
        zip.close();
      },
    };
  } catch (error) {
    zip.close();
    if (error instanceof ZipBombError || signal.aborted) {
      throw error;
    }
    throw new InvalidExport();
  }
}
