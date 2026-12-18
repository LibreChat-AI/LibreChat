import { chatCases } from './cases.mts';
import { setup } from './harness.mts';
import { at, isRecord } from './json.mts';

/**
 * The same cases with the run's events and state in Redis. They are compared with the recordings
 * made in memory: where a run is kept must not change what it does.
 */
const harness = setup({ redis: true });

chatCases(harness, {
  names: [
    'new',
    'stop-before-first-token',
    'stop',
    'nobody-follows',
    'come-back',
    'approval-approve',
    'approval-reject',
    'question',
    'steer',
    'queued',
  ],
  settle,
});

/**
 * Leaves out what depends on timing with Redis: the notice that tool calls were dispatched is sent
 * beside the other events and can come later, and a reader who arrives just after the start gets a
 * first event made from the run's stored state, without `turn`.
 */
function settle(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(settle);
    const notice = (item: unknown) => at(item, 'data', 'event') === 'on_tool_calls_dispatched';
    return [...items.filter((item) => !notice(item)), ...items.filter(notice)];
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) => key !== 'generationWriteEpoch' && !(key === 'turn' && value.created === true),
      )
      .map(([key, item]) => [key, settle(item)]),
  );
}
