import JSZip from 'jszip';
import { readZipEntry } from './archive';

const MB = 1024 * 1024;

async function open(sizes: number[]) {
  const zip = new JSZip();
  sizes.forEach((size, index) => zip.file(`${index}.txt`, Buffer.alloc(size)));
  const packed = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return Object.values((await JSZip.loadAsync(packed)).files);
}

describe('readZipEntry', () => {
  it('reads an entry up to its own limit', async () => {
    const [entry] = await open([1000]);
    expect((await readZipEntry(entry, 1000)).buffer).toHaveLength(1000);
    expect((await readZipEntry(entry, 999)).buffer).toBeNull();
  });

  it('counts entries that are read at the same time against one budget', async () => {
    const entries = await open(Array.from({ length: 8 }, () => 2 * MB));
    const budget = { left: 4 * MB };
    const results = await Promise.all(entries.map((entry) => readZipEntry(entry, budget)));
    const read = results.reduce((sum, { bytesRead }) => sum + bytesRead, 0);
    const kept = results.reduce((sum, { buffer }) => sum + (buffer?.length ?? 0), 0);
    expect(kept).toBeLessThanOrEqual(4 * MB);
    expect(read).toBeLessThan(5 * MB);
    expect(results.some(({ buffer }) => buffer === null)).toBe(true);
  });
});
