import { ReasoningEffort } from 'librechat-data-provider';
import { isValidTimezone } from '~/schedules/cadence';

const RANGES = {
  temperature: [0, 2],
  top_p: [0, 1],
  presence_penalty: [-2, 2],
  frequency_penalty: [-2, 2],
} as const;

/** The efforts a caller may name. */
const EFFORTS: string[] = Object.values(ReasoningEffort).filter(Boolean);

/**
 * Why the model settings of a request are refused, if any is no value the APIs know. Whether a
 * known one is applied depends on the agent and its model, and is no error.
 */
export function describeInvalidParameter(
  request: Record<string, unknown>,
  { limits, effort }: { limits: readonly string[]; effort: { name: string; value: unknown } },
): string | undefined {
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const value = request[key];
    if (value == null) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      return `${key} must be a number between ${min} and ${max}`;
    }
  }
  for (const key of limits) {
    const value = request[key];
    if (value != null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
      return `${key} must be a positive integer or null`;
    }
  }
  const { timezone } = request;
  if (timezone && (typeof timezone !== 'string' || !isValidTimezone(timezone))) {
    return 'timezone must be an IANA time zone, such as Europe/Berlin';
  }
  if (request.memory !== undefined && request.memory !== 'none') {
    return 'memory must be none, or left out';
  }
  if (request.visuals !== undefined && typeof request.visuals !== 'boolean') {
    return 'visuals must be true or false';
  }
  const { name, value } = effort;
  if (value != null && (typeof value !== 'string' || !EFFORTS.includes(value))) {
    return `${name} must be one of ${EFFORTS.join(', ')}`;
  }
  return undefined;
}
