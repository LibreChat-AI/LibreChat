import { SUBSCRIBE, toolNeedsSchema, SUBSCRIBE_INSTRUCTIONS_MAX } from 'librechat-data-provider';
import type { FollowTerms, ToolNeeds } from 'librechat-data-provider';

/** What a `subscribe` call asks for, read from its arguments. */
export interface SubscribeRequest extends Partial<FollowTerms> {
  item: string;
  /** Only these event types. Absent: everything about the item. */
  events?: string[];
  instructions?: string;
  /** The tools the agent asks for. Asking allows nothing. */
  needs?: ToolNeeds;
}

const FIELDS = new Set(['item', 'events', 'instructions', 'days', 'bots', 'needs']);
const MAX_ITEM_CHARS = 500;
const MAX_EVENTS = 20;

const isPlain = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && /^[ -~]+$/.test(value);

/** Reads what tools a call asks for, or nothing where a name holds more than it shows. */
export function readNeeds(value: unknown): ToolNeeds | undefined {
  const asked = toolNeedsSchema.safeParse(value);
  return asked.success && asked.data.tools.every((tool) => isPlain(tool, 256))
    ? asked.data
    : undefined;
}

/**
 * Reads the call, or nothing where a person would be shown less than it holds: another tool of
 * this name, a field this does not know, or a value of the wrong kind or longer than the server
 * takes. The arguments are then shown as they are.
 */
export function readSubscribeRequest(
  toolName: string,
  args: Record<string, unknown> | undefined,
): SubscribeRequest | undefined {
  if (toolName !== SUBSCRIBE || args == null) return undefined;
  for (const field of Object.keys(args)) {
    if (FIELDS.has(field)) continue;
    // The approval hook binds its proposal to the connection and trigger revision.
    if (
      field !== 'approvalKey' ||
      typeof args[field] !== 'string' ||
      !/^[a-f0-9]{64}$/.test(args[field])
    )
      return undefined;
  }
  const { item, events, instructions, days, bots, needs } = args;
  if (!isPlain(item, MAX_ITEM_CHARS)) return undefined;
  const request: SubscribeRequest = { item };
  if (events != null) {
    if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS) {
      return undefined;
    }
    const types = events.filter((type) => isPlain(type, 100));
    if (types.length !== events.length) return undefined;
    request.events = types;
  }
  if (instructions != null) {
    if (typeof instructions !== 'string') return undefined;
    if (instructions.length > SUBSCRIBE_INSTRUCTIONS_MAX) return undefined;
    if (instructions.trim() !== '') request.instructions = instructions;
  }
  if (days != null) {
    if (typeof days !== 'number') return undefined;
    request.days = days;
  }
  if (bots != null) {
    if (typeof bots !== 'boolean') return undefined;
    request.bots = bots;
  }
  if (needs != null) {
    request.needs = readNeeds(needs);
    if (!request.needs) return undefined;
  }
  return request;
}
