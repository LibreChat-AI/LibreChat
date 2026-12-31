import { z } from 'zod';
import type { TArtifactRecordChange } from './types/exhibits';

/** The frame allows ten parameters, two of which identify a row and the revision being edited. */
const key = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine((name) => !['id', 'revision', 'constructor', 'prototype'].includes(name));
const field = z.union([z.string().max(2048), z.boolean(), z.number().finite()]);
const values = z.preprocess(
  (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return;
    }
    /** Check the original keys because z.record silently drops __proto__. */
    const keys = Object.keys(input);
    return keys.length > 0 && keys.length <= 8 && !keys.includes('__proto__') ? input : undefined;
  },
  z.record(key, field),
);
const id = z.string().uuid();
const revision = z.string().uuid();
const change = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), id, values }).strict(),
  z.object({ action: z.literal('replace'), id, revision, values }).strict(),
  z.object({ action: z.literal('remove'), id, revision }).strict(),
]);

/** Validate what the host will ask a person to approve, and validate it again at the API. */
export function readArtifactRecordChange(input: unknown): TArtifactRecordChange | undefined {
  const parsed = change.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}
