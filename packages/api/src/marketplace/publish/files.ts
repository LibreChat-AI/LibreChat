import type { SkillFileRow } from '../kinds';
import type { ServerRequest } from '~/types';
import { resolveDownloadPath } from '~/storage/path';

type GetStrategy = (source: string) => {
  getDownloadStream?: (req: ServerRequest, filepath: string) => Promise<NodeJS.ReadableStream>;
};

/**
 * Reads a skill file's bytes through the file storage strategy it was uploaded with, stopping
 * once more than `maxBytes` have arrived so an oversized file is never held whole.
 */
export function createSkillFileReader(deps: { getStrategyFunctions: GetStrategy }) {
  return async function readSkillFile(
    req: ServerRequest,
    file: SkillFileRow,
    maxBytes: number,
  ): Promise<Buffer> {
    const strategy = deps.getStrategyFunctions(file.source ?? '');
    if (!strategy.getDownloadStream) {
      throw new Error('Skill file storage cannot be read');
    }
    const stream = await strategy.getDownloadStream(
      req,
      resolveDownloadPath({ filepath: file.filepath ?? '', storageKey: file.storageKey }),
    );
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      total += buffer.length;
      if (total > maxBytes) {
        break;
      }
    }
    return Buffer.concat(chunks);
  };
}
