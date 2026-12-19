export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Accepts `YYYY-MM-DD` (interpreted as UTC by the downstream Date parse) or a
 * full ISO 8601 / RFC 3339 timestamp that includes either `Z` or a `±HH:MM`
 * offset. Local-time strings without a zone are rejected so every input maps to
 * an unambiguous instant.
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a filter date. `boundary` controls how a bare `YYYY-MM-DD` is widened:
 * `start` leaves it at 00:00:00.000Z (default for `from`), `end` snaps it to
 * 23:59:59.999Z so `to=2025-01-15` includes everything on January 15 instead of
 * cutting off at midnight. Full ISO timestamps are honored exactly.
 */
export function parseIsoDate(
  raw: unknown,
  boundary: 'start' | 'end' = 'start',
): ParseResult<Date | undefined> {
  if (raw == null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: 'Date must be a string' };
  if (!ISO_DATE_RE.test(raw)) return { ok: false, error: 'Date must be ISO 8601' };
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return { ok: false, error: 'Invalid date' };
  /**
   * `new Date('2025-02-31')` (and the timestamp form `2025-02-31T00:00:00Z`)
   * silently normalizes to March 3 rather than throwing. Validate the literal
   * calendar tokens — independent of any time/zone, so legitimate offset shifts
   * are unaffected — so an out-of-range day is rejected instead of quietly
   * shifting the queried window.
   */
  const [year, month, day] = raw.slice(0, 10).split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > lastDayOfMonth) {
    return { ok: false, error: 'Invalid date' };
  }
  if (boundary === 'end' && DATE_ONLY_RE.test(raw)) {
    d.setUTCHours(23, 59, 59, 999);
  }
  return { ok: true, value: d };
}
