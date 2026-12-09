import { z } from 'zod';
import {
  Constants,
  ResourceType,
  ListingErrorCodes,
  PROMPT_LENGTH_CEILING,
} from 'librechat-data-provider';
import type { MarketplaceKind, Projection, KindResult, KindLimits } from './types';
import { extractPromptContent } from '~/protection/adapters/submissions';
import { buildCard } from './types';

const PROMPT_DEFAULT_MAX = 200_000;

/** The prompt payload; nothing outside these fields reaches a version. */
export type PromptPayload = {
  name: string;
  command?: string;
  category: string;
  prompt: string;
  type: 'text' | 'chat';
  numberOfGenerations?: number;
};

/** The payload schema with the prompt text bounded at `maxLength`. */
export const createPromptSchema = (maxLength: number): z.ZodType<PromptPayload> =>
  z
    .object({
      name: z.string().min(1).max(256),
      command: z
        .string()
        .regex(/^[a-z0-9-]+$/)
        .max(Constants.COMMANDS_MAX_LENGTH as number)
        .optional(),
      category: z.string().max(100),
      prompt: z.string().min(1).max(maxLength),
      type: z.enum(['text', 'chat']),
      numberOfGenerations: z.number().int().min(0).optional(),
    })
    .strict();

/** The stored-shape bound: the configurable ceiling, since `load` enforces the configured limit. */
export const promptPayloadSchema: z.ZodType<PromptPayload> =
  createPromptSchema(PROMPT_LENGTH_CEILING);

/** A prompt group with its production prompt, as `getPromptGroup` returns it. */
export interface PromptSource {
  name?: string;
  command?: string | null;
  category?: string;
  source?: string;
  numberOfGenerations?: number;
  productionPrompt?: { prompt?: string; type?: string } | null;
  marketplace?: { disabled?: boolean };
}

export interface PromptKindDeps {
  getPromptGroup: (filter: { _id: string }) => Promise<PromptSource | null>;
}

/** Named fields only: the group's name, command, category, numberOfGenerations and production prompt. */
export function projectPrompt(
  source: PromptSource,
  limits?: Pick<KindLimits, 'maxPromptLength'>,
): KindResult<Projection> {
  if ((source.source ?? 'native') !== 'native') {
    return { ok: false, error: { code: ListingErrorCodes.FIELD_UNSUPPORTED, path: 'source' } };
  }
  const production = source.productionPrompt;
  if (!production?.prompt) {
    return { ok: false, error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE, path: 'prompt' } };
  }
  const parsed = createPromptSchema(limits?.maxPromptLength ?? PROMPT_DEFAULT_MAX).safeParse({
    name: source.name,
    ...(source.command ? { command: source.command } : {}),
    category: source.category ?? '',
    prompt: production.prompt,
    type: production.type ?? 'text',
    ...(source.numberOfGenerations ? { numberOfGenerations: source.numberOfGenerations } : {}),
  });
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.') || 'payload';
    return { ok: false, error: { code: ListingErrorCodes.INVALID, path } };
  }
  return { ok: true, value: { payload: parsed.data, files: [] } };
}

export function createPromptKind(deps: PromptKindDeps): MarketplaceKind {
  return {
    kind: 'prompt',
    resourceType: ResourceType.PROMPTGROUP,
    schema: promptPayloadSchema,
    async load({ limits }, id) {
      const group = await deps.getPromptGroup({ _id: id });
      if (!group || group.marketplace?.disabled === true) {
        return { ok: false, error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE } };
      }
      return projectPrompt(group, limits);
    },
    capabilities: () => [],
    card({ payload }, input, base) {
      return buildCard(
        { name: String(payload.name), category: String(payload.category ?? '') },
        input,
        base,
      );
    },
    cardFragments(card) {
      return extractPromptContent({
        name: card.name,
        oneliner: [card.summary, ...card.tags].join(' '),
        category: card.category,
      });
    },
    fragments({ payload }) {
      return extractPromptContent({
        name: payload.name as string,
        command: payload.command as string | undefined,
        category: payload.category as string,
        prompt: payload.prompt as string,
      });
    },
  };
}
