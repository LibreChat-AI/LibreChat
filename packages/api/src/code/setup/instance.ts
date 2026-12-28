import { normalizeBrowserEnrollmentInstance } from '@librechat/code/browser-enrollment';

/** The canonical form of an address people open, or undefined when setup cannot use it. */
export function normalizeInstance(value: string): string | undefined {
  try {
    return normalizeBrowserEnrollmentInstance(value.trim());
  } catch {
    return undefined;
  }
}
