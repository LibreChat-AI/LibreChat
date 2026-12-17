import { z } from 'zod';
import type { TArtifactFindings } from './types/exhibits';

/**
 * Not settings: the script that collects the findings keeps to the same numbers, and they have to
 * fit into the answer of a tool.
 */
const MAX_ENTRIES = 20;
const MAX_MESSAGE = 500;
const MAX_ADDRESS = 200;
const MAX_WORD = 60;
/**
 * Of everything together. Characters outside of Latin take up to three bytes, so the limits above do
 * not keep a report below the 16 KB that the server takes.
 */
const MAX_BYTES = 12 * 1024;

/** Control characters, line breaks, and marks that turn the direction of the text around. */
const UNSEEN = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;
/** Up to the path of a file: the signed address, which opens the version for anyone, also cut off. */
const SIGNED = /(?:https?:\/\/[^\s/]+)?\/exhibit\/[\w.~%-]*(?:\/(?:files\/)?)?/gi;
/** Half of a character that was cut in two. */
const CUT = /[\uD800-\uDBFF]$/;

const text = (max: number, empty = '') =>
  z
    .string()
    .transform(
      (value) =>
        value.replace(UNSEEN, ' ').replace(SIGNED, '').trim().slice(0, max).replace(CUT, '') ||
        empty,
    );
const list = <T extends z.ZodTypeAny>(entry: T) =>
  z.array(entry).transform((entries) => entries.slice(0, MAX_ENTRIES));
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const findingsSchema = z.object({
  status: z.enum(['ok', 'blank', 'errors', 'timeout']),
  errors: list(
    z.object({
      message: text(MAX_MESSAGE, 'Unknown error'),
      path: text(MAX_ADDRESS).optional(),
      line: count.optional(),
    }),
  ),
  failedRequests: list(
    z.object({ url: text(MAX_ADDRESS, 'unknown'), reason: text(MAX_WORD, 'unknown') }),
  ),
  violations: list(z.object({ directive: text(MAX_WORD, 'unknown'), url: text(MAX_ADDRESS) })),
  signals: z
    .object({
      textLength: count,
      elements: count,
      emptyCanvases: count,
      overflows: z.boolean(),
      firstContent: count.optional(),
    })
    .optional(),
});

const sizeOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Leaves out the last entries of the longest list until the whole fits. The first say the most. */
function fit<T extends Pick<TArtifactFindings, 'errors' | 'failedRequests' | 'violations'>>(
  findings: T,
): T {
  const { errors, failedRequests, violations } = findings;
  const lists: unknown[][] = [errors, failedRequests, violations];
  let size = sizeOf(findings);
  while (size > MAX_BYTES) {
    const longest = lists.reduce((one, other) => (other.length > one.length ? other : one));
    size -= sizeOf(longest.pop()) + 1;
  }
  return findings;
}

/**
 * Reads what a displayed artifact says about itself, or answers null when it is nothing of the
 * kind. The page can have written any of it, so everything is cut and cleaned here. Used by the
 * panel before it shows the findings, and again by the server, which does not rely on the panel.
 */
export function readArtifactFindings(input: unknown): TArtifactFindings | null {
  const parsed = findingsSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const { status, ...found } = fit(parsed.data);
  const { errors, failedRequests, violations } = found;
  const hasProblems = errors.length + failedRequests.length + violations.length > 0;
  /** Never "ok" next to a problem. */
  return { ...found, status: hasProblems && status !== 'timeout' ? 'errors' : status };
}
