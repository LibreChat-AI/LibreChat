import { z } from 'zod';

/** Not settings: the editor keeps to the same numbers, and an agent pays for every mark. */
export const MAX_BYTES: number = 64 * 1024;
export const MAX_MARKS: number = 30;
const MAX_SIDE = 20_000;

/** Control characters, line breaks, and marks that turn the direction of the text around. */
export const UNSEEN: RegExp = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;

/** Of what was visible. */
export const thousandth: z.ZodNumber = z.number().int().min(0).max(1_000);
export const side: z.ZodNumber = z.number().int().min(1).max(MAX_SIDE);
