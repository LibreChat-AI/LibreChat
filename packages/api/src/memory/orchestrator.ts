import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns } from 'librechat-data-provider';
import type { FiltersConfig, TMemoryConfig } from 'librechat-data-provider';
import type { MemoryMessage, MemoryProvider, MemoryRecord } from './mem0';
import { extractMemoryContent } from '~/protection/adapters/submissions';
import { inspectContent } from '~/protection/runtime';
import { getSafeErrorMetadata } from '~/utils/errors';
import { selectMemoryProvider } from './provider';

const MAX_QUERY_CHARS = 10_000;
const MAX_TURN_CHARS = 100_000;

export type Mem0Turn =
  | { active: false }
  | {
      active: true;
      retrieve: boolean;
      extract: boolean;
      provider?: MemoryProvider;
    };

interface UserMessage {
  isCreatedByUser?: boolean;
  text?: unknown;
}

/** The latest user message is the search query. It exists before memory loading starts. */
export function latestUserText(messages: readonly UserMessage[] | null | undefined): string {
  if (!messages?.length) {
    return '';
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.isCreatedByUser === true && typeof message.text === 'string') {
      return message.text;
    }
  }
  const last = messages[messages.length - 1];
  return typeof last?.text === 'string' ? last.text : '';
}

/**
 * `active` means Mem0 was selected, including when its URL cannot be called.
 * Callers must not fall through to Mongo in that case.
 */
export function resolveMem0Turn(
  config: TMemoryConfig | undefined,
  options: { temporary?: boolean } = {},
): Mem0Turn {
  const selected = selectMemoryProvider(config);
  if (selected.kind === 'mongo') {
    return { active: false };
  }
  if (selected.kind === 'unavailable') {
    logger.warn('[mem0] selected but the configured URL cannot be called');
    return { active: true, retrieve: false, extract: false };
  }
  return {
    active: true,
    provider: selected.provider,
    retrieve: config?.mem0?.autoRetrieve === true,
    extract: config?.mem0?.autoExtract === true && options.temporary !== true,
  };
}

export async function retrieveMem0Context(input: {
  provider: MemoryProvider;
  userId: string;
  agentId?: string;
  query: string;
  limit?: number;
  threshold?: number;
  maxContextTokens?: number;
  countTokens?: (text: string) => number | Promise<number>;
}): Promise<string | undefined> {
  const query = input.query.trim().slice(0, MAX_QUERY_CHARS);
  if (!query) {
    return '';
  }
  try {
    const result = await input.provider.search({
      userId: input.userId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      query,
      limit: input.limit,
      threshold: input.threshold,
    });
    if (!result.ok) {
      logger.warn('[mem0] retrieve failed', { code: result.error.code });
      return undefined;
    }
    return await fitContext(
      result.value,
      input.maxContextTokens ?? 2_000,
      input.countTokens ?? ((text) => Math.ceil(text.length / 4)),
    );
  } catch (error) {
    logger.warn('[mem0] retrieve failed', getSafeErrorMetadata(error));
    return undefined;
  }
}

async function fitContext(
  records: readonly MemoryRecord[],
  budget: number,
  countTokens: (text: string) => number | Promise<number>,
): Promise<string> {
  const lines: string[] = [];
  let used = 0;
  for (const record of records) {
    const tokens = await countTokens(record.text);
    if (used + tokens > budget) {
      break;
    }
    used += tokens;
    lines.push(record.text);
  }
  return lines.join('\n\n');
}

/** Fire after a finished turn. Failures stay on the server and never reject the chat. */
export async function extractMem0Turn(input: {
  provider: MemoryProvider;
  userId: string;
  agentId?: string;
  userText: string;
  assistantText: string;
  filters?: FiltersConfig;
}): Promise<void> {
  const userText = input.userText.trim().slice(0, MAX_TURN_CHARS);
  const assistantText = input.assistantText.trim().slice(0, MAX_TURN_CHARS);
  if (!userText && !assistantText) {
    return;
  }
  try {
    if (hasActivePiiPatterns(input.filters?.memories?.pii)) {
      const finding = inspectContent(
        extractMemoryContent({ value: [userText, assistantText].filter(Boolean).join('\n') }),
        { filters: input.filters },
      );
      if (finding != null) {
        logger.warn('[mem0] skipped extract', { ruleId: finding.ruleId });
        return;
      }
    }
    const messages: MemoryMessage[] = [
      ...(userText ? [{ role: 'user' as const, content: userText }] : []),
      ...(assistantText ? [{ role: 'assistant' as const, content: assistantText }] : []),
    ];
    const result = await input.provider.add({
      userId: input.userId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      messages,
    });
    if (!result.ok) {
      logger.warn('[mem0] extract failed', { code: result.error.code });
    }
  } catch (error) {
    logger.warn('[mem0] extract failed', getSafeErrorMetadata(error));
  }
}
