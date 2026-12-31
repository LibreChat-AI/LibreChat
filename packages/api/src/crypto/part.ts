import type { Sealer } from './sealer';

export const SEALED = 'sealed';

export type Part = Record<string, unknown>;

export const isPart = (value: unknown): value is Part =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Puts the secret fields of a record into one sealed value beside the open ones. */
export async function sealPart(
  part: Part,
  isSecret: (field: string) => boolean,
  sealer?: Sealer,
): Promise<Part> {
  const secrets: Part = {};
  const rest: Part = {};
  for (const [field, value] of Object.entries(part)) {
    if (value === undefined) continue;
    (field !== SEALED && isSecret(field) ? secrets : rest)[field] = value;
  }
  if (Object.keys(secrets).length === 0) return part;
  if (!sealer) throw new Error('This process cannot seal credentials');
  return { ...rest, [SEALED]: await sealer.seal(JSON.stringify(secrets)) };
}

/** The record as it was before `sealPart`. */
export async function openPart(part: Part, sealer?: Sealer): Promise<Part> {
  const { [SEALED]: sealed, ...rest } = part;
  if (typeof sealed !== 'string' || !sealer) return part;
  const secrets: unknown = JSON.parse(await sealer.open(sealed));
  return isPart(secrets) ? { ...rest, ...secrets } : rest;
}
