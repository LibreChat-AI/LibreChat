import { z } from 'zod';
import { posix } from 'node:path';

const ROOT = '/mnt/data';

/** A file that is not in the sandbox because it is too large for it. */
export interface OversizedFile {
  path: string;
  size?: number;
}

/** One form for every way to write a path of the sandbox. */
const toKey = (path: string): string => posix.resolve(ROOT, path);

export const findOversized = (
  files: readonly OversizedFile[] | undefined,
  path: string,
): OversizedFile | undefined => files?.find((file) => toKey(file.path) === toKey(path));

const outputSchema = z.object({
  files: z.array(z.object({ name: z.string() })).default([]),
  artifact_truncation: z
    .object({
      reasons: z.object({ size: z.number().optional() }),
      skipped: z.array(z.string()),
      skipped_count: z.number(),
    })
    .optional(),
});

/**
 * Files that code has made and that the sandbox did not keep because of their size. Only the
 * answer to that code says so: for a later call they are not there.
 */
export class OversizedOutputs {
  private readonly paths = new Map<string, Set<string>>();

  /** `scope` is the execution whose calls share files. */
  record(scope: string, artifact: unknown): void {
    const { data } = outputSchema.safeParse(artifact);
    if (!data) {
      return;
    }
    const paths = this.paths.get(scope) ?? new Set<string>();
    for (const { name } of data.files) {
      paths.delete(toKey(name));
    }
    const left = data.artifact_truncation;
    /** The reasons are only counted, so a path has a known one only if all have the same. */
    if (left && left.reasons.size === left.skipped_count) {
      left.skipped.forEach((path) => paths.add(toKey(path)));
    }
    this.paths.set(scope, paths);
  }

  list(scope: string): OversizedFile[] {
    return [...(this.paths.get(scope) ?? [])].map((path) => ({ path }));
  }
}
