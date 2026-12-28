import type { PrivateTextCipher } from './crypto';
import type { UserTextKeyOptions } from './keys';
import type { TextPolicy } from './redact';
import { createWriterKeys, findPrivateTexts, markerOf, messageText } from './redact';
import { inspectContent } from '../runtime';
import { BrokenTextKey } from './keys';

/** What a record keeps in place of a text that could not be protected. */
export const WITHHELD = '[withheld]';

/** The same text with markers, or word that it may not be kept. */
export type MarkedText = { ok: true; text: string; cipher: PrivateTextCipher } | { ok: false };

/**
 * For a text that is stored before its run starts. Resolves to nothing where `redact` finds nothing.
 * The markers depend on the text and its writer's key alone, so the same text is kept the same way.
 * Not `ok` is a text with something to replace that cannot be, because of the policy or because its
 * writer's stored key does not open. Rejects on any other failure, which another try may get past.
 */
export type MarkText = (
  userId: string,
  text: string,
  policy: TextPolicy,
) => Promise<MarkedText | undefined>;

export function createTextMarker(options: UserTextKeyOptions): MarkText {
  const readKey = createWriterKeys(options);
  return async (userId, text, policy) => {
    let found: ReturnType<typeof findPrivateTexts>;
    try {
      found = findPrivateTexts([text], policy);
    } catch {
      /* Too long or too many. That matters only where there is something to replace. */
      return inspectContent([messageText(text)], policy) == null ? undefined : { ok: false };
    }
    if (!found) return undefined;
    try {
      const { cipher } = await readKey(userId);
      const [marked] = found.write(markerOf(cipher));
      return { ok: true, text: marked, cipher };
    } catch (error) {
      if (error instanceof BrokenTextKey) return { ok: false };
      throw error;
    }
  };
}
