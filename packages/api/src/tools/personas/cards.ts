import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import { toToolParameters } from '../schema';

export const SubmitPersonaCardsToolName = 'submit_persona_cards';
export const SubmitPersonaCardsToolDescription =
  'Validate and format a complete batch of persona cards. Call once with every requested persona. New cards receive server-generated IDs; revision inputs preserve their supplied persona_id values. Returns ready-to-display Markdown on success or a validation error to repair.';

type Verification = {
  status: 'corroborated' | 'mixed' | 'uncorroborated';
  evidence: Array<{ claim: string; sources: string[] }>;
  assumptions: string[];
};

type Card = {
  persona_id?: string;
  handle: string;
  name: string;
  age: number;
  occupation: string;
  location: string;
  interests: string[];
  avoids: string[];
  engagement_archetype: string;
  active_hours: string;
  vibe: string;
  details: string | null;
  verification: Verification;
};

const evidenceSchema = z
  .object({
    claim: z.string().min(1),
    sources: z.array(z.string().url()),
  })
  .strict();

const verificationSchema = z
  .object({
    status: z.enum(['corroborated', 'mixed', 'uncorroborated']),
    evidence: z.array(evidenceSchema),
    assumptions: z.array(z.string().min(1)),
  })
  .strict();

const cardSchema: z.ZodType<Card> = z
  .object({
    persona_id: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,200}$/)
      .optional(),
    handle: z.string().min(1),
    name: z.string().min(1),
    age: z.number().int(),
    occupation: z.string().min(1),
    location: z.string().min(1),
    interests: z.array(z.string().min(1)).min(1),
    avoids: z.array(z.string().min(1)).min(1),
    engagement_archetype: z.string().min(1),
    active_hours: z.string().min(1),
    vibe: z.string().min(1),
    details: z.string().nullable(),
    verification: verificationSchema,
  })
  .strict();

const batchSchema: z.ZodType<{ personas: Card[] }> = z
  .object({
    personas: z.array(cardSchema).min(1).max(8),
  })
  .strict();

export const submitPersonaCardsParameters: Record<string, unknown> = toToolParameters(
  batchSchema,
) as Record<string, unknown>;

type AcceptedCard = Card & { persona_id: string };

type SubmissionResult =
  | { ok: true; value: { personas: AcceptedCard[] } }
  | { ok: false; error: { code: string; path?: string; first?: number; duplicate?: number } };

/** Prevent user content from opening or closing a nested artifact or changing table structure. */
function text(value: string): string {
  return value.replace(/:::/g, '∷').replace(/\s+/g, ' ').trim();
}

function cell(value: string): string {
  return text(value).replace(/\|/g, '\\|');
}

function details(value: string | null): string {
  return value == null || value.trim() === '' ? '(none)' : value.replace(/:::/g, '∷').trim();
}

function list(values: string[]): string {
  return values.map((value) => `- ${text(value)}`).join('\n');
}

function formatVerification(verification: Verification): string[] {
  const lines = ['### Verification', '', `**Status:** ${text(verification.status)}`, ''];

  if (verification.evidence.length === 0) {
    lines.push('- No corroborating OSINT was found; these choices are fictional assumptions.');
  } else {
    for (const evidence of verification.evidence) {
      const sources = evidence.sources.map((source) => `<${source}>`).join(', ');
      lines.push(`- ${text(evidence.claim)}${sources ? ` — ${sources}` : ''}`);
    }
  }

  lines.push('', '**Assumptions:**', '');
  if (verification.assumptions.length === 0) {
    lines.push('(none)');
  } else {
    lines.push(list(verification.assumptions));
  }
  return lines;
}

function displayHandle(handle: string): string {
  const normalized = text(handle);
  return normalized.startsWith('@') ? normalized : `@${normalized}`;
}

export function formatPersonaCards(cards: AcceptedCard[]): string {
  const lines = [
    '# Persona Definitions',
    '',
    '## Roster',
    '',
    '| Handle | Name | Occupation | Location | Engagement | Active hours | Vibe |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const card of cards) {
    lines.push(
      `| ${cell(displayHandle(card.handle))} | ${cell(card.name)} | ${cell(card.occupation)} | ${cell(card.location)} | ${cell(card.engagement_archetype)} | ${cell(card.active_hours)} | ${cell(card.vibe)} |`,
    );
  }

  for (const card of cards) {
    lines.push(
      '',
      `## ${displayHandle(card.handle)}`,
      '',
      `**Persona ID:** ${text(card.persona_id)}`,
      '',
      `**Name:** ${text(card.name)}`,
      '',
      `**Age:** ${card.age}`,
      '',
      `**Occupation:** ${text(card.occupation)}`,
      '',
      `**Location:** ${text(card.location)}`,
      '',
      `**Engagement archetype:** ${text(card.engagement_archetype)}`,
      '',
      `**Active hours:** ${text(card.active_hours)}`,
      '',
      `**Vibe:** ${text(card.vibe)}`,
      '',
      '### Interests',
      '',
      list(card.interests),
      '',
      '### Avoids',
      '',
      list(card.avoids),
      '',
      '### Details',
      '',
      details(card.details),
      '',
      ...formatVerification(card.verification),
    );
  }

  return lines.join('\n');
}

function validateBatch(personas: Card[]): SubmissionResult {
  const seen = new Map<string, number>();
  const ids = new Set<string>();
  for (let index = 0; index < personas.length; index++) {
    const handle = personas[index].handle;
    const first = seen.get(handle);
    if (first != null) {
      return { ok: false, error: { code: 'duplicate_handle', first, duplicate: index } };
    }
    seen.set(handle, index);
    const id = personas[index].persona_id;
    if (id !== undefined && ids.has(id)) {
      return {
        ok: false,
        error: { code: 'duplicate_persona_id', path: `personas.${index}.persona_id` },
      };
    }
    if (id !== undefined) {
      ids.add(id);
    }
  }

  for (let index = 0; index < personas.length; index++) {
    const verification = personas[index].verification;
    if (verification.status !== 'uncorroborated') {
      const sourceCount = verification.evidence.flatMap((evidence) => evidence.sources).length;
      if (sourceCount === 0) {
        return {
          ok: false,
          error: { code: 'missing_evidence', path: `personas.${index}.verification` },
        };
      }
    }
  }

  const cards = personas.map((card) => ({
    ...card,
    persona_id: card.persona_id ?? `id_${randomUUID()}`,
  }));
  return { ok: true, value: { personas: cards } };
}

export function createPersonaCardsTool(): DynamicStructuredTool {
  return tool(
    async ({ personas }) => {
      const result = validateBatch(personas);
      if (!result.ok) {
        return JSON.stringify(result);
      }
      return formatPersonaCards(result.value.personas);
    },
    {
      name: SubmitPersonaCardsToolName,
      description: SubmitPersonaCardsToolDescription,
      schema: batchSchema,
    },
  );
}
