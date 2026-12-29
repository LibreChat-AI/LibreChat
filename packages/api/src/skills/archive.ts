import yauzl from 'yauzl';
import type JSZip from 'jszip';

/**
 * Bounds the directory of a ZIP file before JSZip reads all of it, allowing one directory entry per
 * file in addition to the files. Returns the comment, where Git writes the commit.
 */
export function inspectZip(buffer: Buffer, maxFiles: number): Promise<string> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) {
        return reject(error);
      }
      if (zip.entryCount > 2 * maxFiles) {
        zip.close();
        return reject(new Error('Too many entries in the archive'));
      }
      let files = 0;
      const paths = new Set<string>();
      zip.on('error', reject);
      zip.on('end', () => resolve(String(zip.comment)));
      zip.on('entry', (entry: yauzl.Entry) => {
        const path = entry.fileName;
        if (
          (!path.endsWith('/') && ++files > maxFiles) ||
          paths.has(path) ||
          path.split('/').includes('.') ||
          path.includes('//')
        ) {
          zip.close();
          reject(new Error('Invalid archive entry'));
          return;
        }
        paths.add(path);
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

/** How many more bytes may be read. Entries that share one are counted together as they arrive. */
export interface ByteBudget {
  left: number;
}

export async function readZipEntry(
  zipEntry: JSZip.JSZipObject,
  limit: number | ByteBudget,
): Promise<{ buffer: Buffer | null; bytesRead: number }> {
  const budget = typeof limit === 'number' ? { left: limit } : limit;
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  let exceededLimit = false;
  const entryStream = zipEntry.nodeStream('nodebuffer');

  await new Promise<void>((resolve, reject) => {
    entryStream.on('data', (chunk: Buffer) => {
      if (exceededLimit) {
        return;
      }
      bytesRead += chunk.length;
      budget.left -= chunk.length;
      if (budget.left < 0) {
        exceededLimit = true;
        chunks.length = 0;
        if ('destroy' in entryStream && typeof entryStream.destroy === 'function') {
          entryStream.destroy();
        }
        resolve();
        return;
      }
      chunks.push(chunk);
    });
    entryStream.on('end', resolve);
    entryStream.on('error', reject);
  });

  return {
    buffer: exceededLimit ? null : Buffer.concat(chunks),
    bytesRead,
  };
}
