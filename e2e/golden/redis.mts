import { at, isRecord } from './json.mts';

/**
 * Leaves out what depends on timing with Redis: the notice that tool calls were dispatched is sent
 * beside the other events and can come later.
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
      .filter(([key]) => key !== 'generationWriteEpoch')
      .map(([key, item]) => [key, settle(item)]),
  );
}
