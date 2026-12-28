import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { PII_MARKER_TYPES } from 'librechat-data-provider';
import type { FiltersConfig, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { TextContentFragment } from '../types';
import type { PiiReplacement } from '../transform';
import type { PrivateTextCipher } from './crypto';
import type { UserTextKeyOptions } from './keys';
import { ContentFilterError } from '../../middleware/contentFilter';
import { getSafeErrorMetadata } from '../../utils/errors';
import { createPiiTextTransformer } from '../transform';
import { createUserTextCipher } from './crypto';
import { inspectContent } from '../runtime';
import { createUserTextKeys } from './keys';

const plainMarker = new RegExp(`\\[(?:${PII_MARKER_TYPES})_\\d+\\]`, 'g');

export interface TextPolicy {
  readonly filters?: FiltersConfig;
  readonly legacyPii?: MessageFilterPiiConfig;
}

/** Texts in which something has to be replaced. */
export interface PrivateTexts {
  readonly replacements: number;
  /** The same texts, with the marker that `name` gives in place of each value that was found. */
  write(name: (found: PiiReplacement) => string): string[];
}

/** A person's own text, as the rules for messages see it. */
export const messageText = (text: string): TextContentFragment => ({
  id: 'chat.text',
  path: '/text',
  text,
  source: 'message',
  field: 'text',
  format: 'plain',
  treatment: 'replaceable',
  provenance: 'user',
});

export const replacesText = ({ filters }: TextPolicy): boolean =>
  filters?.messages?.pii?.action === 'redact';

/**
 * Finds what `redact` replaces in the texts of one request, whichever way they came in. `undefined`
 * where there is nothing. Throws where they may not go on: `messageFilter` blocks one of them, or
 * they are over a limit. It is all of the texts or none.
 */
export function findPrivateTexts(
  texts: readonly string[],
  { filters, legacyPii }: TextPolicy,
): PrivateTexts | undefined {
  const rule = filters?.messages?.pii;
  if (rule?.action !== 'redact') return undefined;
  const fragments = texts.map(messageText);
  const blocked = inspectContent(fragments, { legacyPii });
  if (blocked != null) throw new ContentFilterError(blocked);
  const session = createPiiTextTransformer(rule).createSession(texts);
  const results = fragments.map((fragment) => session.transform(fragment));
  const replacements = results.reduce((sum, result) => sum + result.replacements, 0);
  if (replacements === 0) return undefined;
  return {
    replacements,
    write: (name) =>
      results.map(({ content }) =>
        content.replace(plainMarker, (marker) => {
          const found = session.replaced(marker);
          return found ? name(found) : marker;
        }),
      ),
  };
}

/** Without digits, so that no rule for numbers finds something in a marker. 64 bits of the digest. */
const toLetters = (hex: string): string =>
  Array.from(hex.slice(0, 16), (digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');

/** The marker of a value: the same one for its writer, wherever and however often they write it. */
export const markerOf =
  (cipher: PrivateTextCipher) =>
  ({ type, value }: PiiReplacement): string =>
    `[${type}_1_${toLetters(cipher.revision(['value', type, value]))}]`;

/**
 * The same data with a marker such as `[EMAIL_1_<16 letters>]` in its strings where `redact` finds
 * something: for what other people wrote, whose original the model never needs. The markers depend
 * on the data alone, so whoever reads it again gets the same ones. The letters tell the values of
 * one event from those of another in the same conversation. They are made from the data without its
 * private details, so they say nothing about these. Data that cannot be replaced comes back as it
 * is, for the check of the model's input to refuse.
 */
export function markValues<T>(data: T, policy: TextPolicy): T {
  if (!replacesText(policy)) return data;
  const texts: string[] = [];
  JSON.stringify(data, (_key, value) => {
    if (typeof value === 'string') texts.push(value);
    return value;
  });
  try {
    const found = findPrivateTexts(texts, policy);
    if (!found) return data;
    const rest = found.write(({ type, index }) => `[${type}_${index}]`);
    const letters = toLetters(createHash('sha256').update(JSON.stringify(rest)).digest('hex'));
    const next = found.write(({ type, index }) => `[${type}_${index}_${letters}]`).values();
    return JSON.parse(
      JSON.stringify(data, (_key, value) =>
        typeof value === 'string' ? next.next().value : value,
      ),
    );
  } catch {
    return data;
  }
}

export interface WriterKey {
  /** In base64, for the process that runs the turn. */
  readonly key: string;
  readonly cipher: PrivateTextCipher;
}

/** The own key of the person whose text is replaced, made with the first text that needs it. */
export function createWriterKeys(
  options: UserTextKeyOptions,
): (userId: string) => Promise<WriterKey> {
  const keys = createUserTextKeys(options);
  return async (userId) => {
    try {
      if (!userId) throw new Error('Private text has no writer');
      const key = await keys.ensure(userId);
      return { key: key.toString('base64'), cipher: createUserTextCipher(key) };
    } catch (error) {
      logger.error(
        '[private text] The key for private text could not be had',
        getSafeErrorMetadata(error),
      );
      throw error;
    }
  };
}
