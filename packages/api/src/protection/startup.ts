import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns, filterPiiStarterPatternSchema } from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';

/**
 * Says at start-up where `redact` cannot replace text: everywhere but in a new chat message, in the
 * prompt of a scheduled run or an event subscription, in the event such a subscription matched, in a
 * message from Slack or a question from Discord, and in what a caller of the API or another agent
 * says. Such a rule blocks what it finds, which its operator should know. It changes nothing.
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
        '[filters] `filters.messages.pii` replaces what it finds in a new chat message that is only text, in the prompt of a scheduled run or an event subscription, in what the model reads of the event that a subscription matched, in a message sent in Slack and the thread around it, in a question asked in Discord, in the user messages of an API request, in the input of an event and in a message of another agent. It blocks a match in an edit, a file, a quote, instructions, tool arguments and results or the `payload` of an event sent to the API.',
      );
      continue;
    }
    const where = source === 'messages' ? ' without the field `text`' : '';
    logger.warn(
      `[filters] \`filters.${source}.pii\` has the action \`redact\`${where}, which cannot replace text there: what it finds is blocked. Set \`block\` to keep that, or \`audit\` to only report it.`,
    );
  }
}

/**
 * Names the patterns of `messageFilter.pii` that do not exist. `filters` refuses such a name when
 * the configuration loads; here it was always left out, so a server with one keeps starting.
 */
export function checkMessageFilterNames(
  filter: { readonly pii?: { readonly starterPatterns?: readonly string[] } } | null | undefined,
): void {
  const valid = new Set<string>(filterPiiStarterPatternSchema.options);
  const unknown = filter?.pii?.starterPatterns?.filter((id) => !valid.has(id)) ?? [];
  if (unknown.length > 0) {
    logger.warn(
      `[messageFilter.pii] unknown \`starterPatterns\`, which find nothing: ${unknown.map((id) => JSON.stringify(id)).join(', ')}. Valid names: ${[...valid].join(', ')}.`,
    );
  }
}
