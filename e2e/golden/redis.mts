import { at, isRecord } from './json.mts';

/** Fields MongoDB gets from the schema's defaults, and with Redis only sometimes. */
const DEFAULTS: Record<string, string> = {
  chatProjectId: 'null',
  isArchived: 'false',
  title: '"New Chat"',
  error: 'false',
  model: 'null',
  files: '[]',
  tags: '[]',
};

/**
 * Leaves out the known difference that the last test of `redis.test.mts` holds, and what depends on
 * timing with Redis: the notice that tool calls were dispatched is sent beside the other events and
 * can come later, and a reader who arrives just after the start gets a first event made from the
 * run's stored state, without `turn`.
 */
export function settle(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(settle);
    const notice = (item: unknown) => at(item, 'data', 'event') === 'on_tool_calls_dispatched';
    return [...items.filter((item) => !notice(item)), ...items.filter(notice)];
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, item]) =>
          key !== 'generationWriteEpoch' &&
          !(key === 'turn' && value.created === true) &&
          DEFAULTS[key] !== JSON.stringify(item),
      )
      .map(([key, item]) => [key, settle(item)]),
  );
}
