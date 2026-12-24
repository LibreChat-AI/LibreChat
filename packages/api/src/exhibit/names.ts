import { z } from 'zod';

/** What a page calls something that it declares. It is a part of addresses and attributes. */
export const nameSchema: z.ZodString = z
  .string()
  .regex(/^[a-z]\w{0,63}$/i, 'a name begins with a letter and has only letters, digits and _');

/** A wrong key says only that it is wrong. Why is one level deeper. */
export const reasonOf = (issue: z.core.$ZodIssue): string =>
  (issue.code === 'invalid_key' && issue.issues[0]?.message) || issue.message;
