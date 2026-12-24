import { z } from 'zod';
import type { TArtifactBuildError, TArtifactLive, TLiveParam } from 'librechat-data-provider';
import { nameSchema, reasonOf } from '../names';

/**
 * Not settings. A person agrees to calls because they can read all of them, and because so little
 * fits into the parameters that a page cannot pass on what it has read. Both rest on these numbers.
 */
const MAX_CALLS = 10;
const MAX_PARAMS = 4;
const MAX_VALUES = 50;
const MAX_COMBINATIONS = 2 ** 32;
const MAX_FIXED_BYTES = 2 * 1024;

const MAX_NAME = 200;
const DAY_SECONDS = 86_400;
const MAX_ERRORS = 10;
const MAX_MESSAGE = 200;
const DAY_MS = DAY_SECONDS * 1000;

export const isDay = (value: string): boolean => {
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
};

const day = z.string().refine(isDay, 'must be a day such as 2026-01-31');
const whole = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const value = z.union([z.string(), z.number().finite()]);

const paramSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('enum'), values: z.array(value).min(1).max(MAX_VALUES) }).strict(),
  z.object({ type: z.literal('boolean') }).strict(),
  z.object({ type: z.literal('date'), min: day, max: day }).strict(),
  z.object({ type: z.literal('integer'), min: whole, max: whole }).strict(),
]);

/** How many different values a page can send. Below 1 when the range is the wrong way round. */
function countValues(param: TLiveParam): number {
  switch (param.type) {
    case 'enum':
      return new Set(param.values).size;
    case 'boolean':
      return 2;
    case 'date':
      return (Date.parse(param.max) - Date.parse(param.min)) / DAY_MS + 1;
    case 'integer':
      return param.max - param.min + 1;
  }
}

const paramName = z
  .string()
  .regex(/^[\w.$-]{1,64}$/, 'the name of a parameter has only letters, digits and _ . $ -');

const callSchema = z
  .object({
    server: z.string().min(1).max(MAX_NAME),
    tool: z.string().min(1).max(MAX_NAME),
    arguments: z.record(z.string(), z.unknown()).default({}),
    params: z.record(paramName, paramSchema).default({}),
    refresh: z.number().int().min(1).max(DAY_SECONDS).optional(),
  })
  .strict()
  .superRefine(({ arguments: fixed, params }, context) => {
    const refuse = (message: string, ...path: string[]) =>
      context.addIssue({ code: 'custom', path, message });
    const entries = Object.entries(params);
    if (entries.length > MAX_PARAMS) {
      refuse(`takes at most ${MAX_PARAMS} parameters`, 'params');
    }
    for (const [name, param] of entries) {
      if (Object.keys(fixed).includes(name)) {
        refuse('is among the fixed arguments as well', 'params', name);
      }
      if (countValues(param) < 1) {
        refuse('has a range that ends before it begins', 'params', name);
      }
    }
    const combinations = entries.reduce((total, [, param]) => total * countValues(param), 1);
    if (combinations > MAX_COMBINATIONS) {
      refuse('allows too many combinations: use shorter ranges or fewer parameters', 'params');
    }
    const shown = entries.flatMap(([, param]) => (param.type === 'enum' ? [param.values] : []));
    if (Buffer.byteLength(JSON.stringify([fixed, shown])) > MAX_FIXED_BYTES) {
      refuse(`has more than ${MAX_FIXED_BYTES} bytes of fixed arguments and values`);
    }
  });

const liveSchema = z
  .object({ calls: z.record(nameSchema, callSchema) })
  .strict()
  .refine(({ calls }) => Object.keys(calls).length > 0, 'names no call')
  .refine(
    ({ calls }) => Object.keys(calls).length <= MAX_CALLS,
    `names more than ${MAX_CALLS} calls`,
  );

export type LiveParsed =
  | { ok: true; value: TArtifactLive }
  | { ok: false; error: { code: 'invalid_live'; errors: TArtifactBuildError[] } };

/** Reads the calls that a page may make. Every problem names the place it is at. */
export function parseLive(input: unknown): LiveParsed {
  const parsed = liveSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  const errors = parsed.error.issues.slice(0, MAX_ERRORS).map((issue) => ({
    code: 'invalid_call',
    message: `${['live', ...issue.path].join('.')}: ${reasonOf(issue)}`.slice(0, MAX_MESSAGE),
  }));
  return { ok: false, error: { code: 'invalid_live', errors } };
}

/** As it is stored: names of arguments can hold dots and dollar signs, which a field cannot. */
export const writeCalls = ({ calls }: TArtifactLive): string => JSON.stringify(calls);

/** Only for what `writeCalls` has written. */
export function readCalls(stored: string): TArtifactLive {
  const calls: TArtifactLive['calls'] = JSON.parse(stored);
  return { calls };
}
