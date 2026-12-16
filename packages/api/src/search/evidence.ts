import {
  DEFAULT_PII_REDACTION_MAX_CHARACTERS,
  destinationPolicyVersion,
  filtersConfigSchema,
  messageFilterPiiSchema,
} from 'librechat-data-provider';
import type {
  DestinationEvidence,
  FiltersConfig,
  MessageFilterPiiConfig,
} from 'librechat-data-provider';
import type { TextContentFragment } from '../protection/types';
import type { SearchCandidate } from './projection';
import { createConfiguredContentInspector } from '../protection/runtime';
import { searchDestination } from './projection';

export interface SearchPolicy {
  readonly filters?: FiltersConfig;
  readonly legacyPii?: MessageFilterPiiConfig;
}

type Inspect = (candidate: SearchCandidate) => DestinationEvidence | undefined;

/** Approve only the existing canonical bytes. No transformation, originals, or assistant prefixes. */
export function createSearchInspector(policy: SearchPolicy | undefined): Inspect | undefined {
  const pii = policy?.filters?.messages?.pii;
  if (
    pii == null ||
    (pii.action != null && pii.action !== 'block' && pii.action !== 'redact') ||
    (pii.fields != null && !pii.fields.includes('text'))
  ) {
    return;
  }
  // Validation is strict: the runtime compiler may otherwise discard an invalid custom rule.
  const parsed = filtersConfigSchema.safeParse({ messages: { pii } });
  const legacy = messageFilterPiiSchema.optional().safeParse(policy?.legacyPii);
  if (!parsed.success || !legacy.success) return;

  const filters = parsed.data;
  const max = filters.messages?.pii?.maxCharacters ?? DEFAULT_PII_REDACTION_MAX_CHARACTERS;
  const active = createConfiguredContentInspector({ filters });
  if (!active) return;
  const inspector = legacy.data
    ? createConfiguredContentInspector({ filters, legacyPii: legacy.data })
    : active;

  return (candidate) => {
    const { text } = candidate;
    if (
      !inspector ||
      candidate.source !== 'user_message' ||
      !text ||
      text.length > max ||
      text.includes('\0') ||
      /[\uD800-\uDFFF]/u.test(text)
    ) {
      return;
    }
    const fragment: TextContentFragment = {
      id: 'stored-message.text',
      path: '/text',
      source: 'message',
      field: 'text',
      format: 'plain',
      provenance: 'user',
      treatment: 'inspect_only',
      text,
    };
    if (!inspector.shouldInspect(fragment) || inspector.inspect([fragment])) return;
    return { ...searchDestination(candidate), version: destinationPolicyVersion, proof: 'clean' };
  };
}
