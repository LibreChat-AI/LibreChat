import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns } from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';

/**
 * Says at start-up where `redact` cannot replace text: everywhere but in the text of a new chat
 * message. Such a rule blocks what it finds, which its operator should know. It changes nothing.
 */
export function checkFilterActions(filters: FiltersConfig | null | undefined): void {
  for (const [source, filter] of Object.entries(filters ?? {})) {
    const pii = filter?.pii;
    if (pii?.action !== 'redact' || !hasActivePiiPatterns(pii)) {
      continue;
    }
    const fields: readonly string[] | undefined = pii.fields;
    if (source === 'messages' && (fields == null || fields.includes('text'))) {
      logger.info(
        '[filters] `filters.messages.pii` replaces what it finds in a new chat message that is only text. It blocks a match in an edit, a file, a quote, an API request or a scheduled run.',
      );
      continue;
    }
    const where = source === 'messages' ? ' without the field `text`' : '';
    logger.warn(
      `[filters] \`filters.${source}.pii\` has the action \`redact\`${where}, which cannot replace text there: what it finds is blocked. Set \`block\` to keep that, or \`audit\` to only report it.`,
    );
  }
}
