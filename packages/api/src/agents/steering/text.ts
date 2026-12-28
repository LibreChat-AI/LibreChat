import type { PluginNote } from 'librechat-data-provider';
import { getReferencedQuotes, mergeQuotedText } from '~/utils';
import { describePluginNotes } from '../client';

/** The model-bound body for a steer: quoted excerpts prepended as Markdown
 *  blockquotes, exactly like `prependQuotes` does for regular user turns. The
 *  persisted part keeps `steer`/`quotes` separate; only this boundary merges.
 *  What plugins added comes last, as it does there (`appendPluginNotes`). */
export function mergeSteerModelText(
  text: string,
  quotes?: string[] | null,
  notes?: readonly PluginNote[],
): string {
  const normalized = getReferencedQuotes(quotes);
  const merged = normalized != null ? mergeQuotedText(text, normalized) : text;
  return notes?.length ? `${merged}\n\n${describePluginNotes(notes)}` : merged;
}
