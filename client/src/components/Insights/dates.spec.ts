import {
  DATE_FALLBACK,
  formatDateWithFormatter,
  formatInsightDate,
  formatRecentChatDate,
  parseValidDate,
} from './dates';

describe('Insights date formatting', () => {
  const referenceNow = new Date('2026-12-04T12:00:00.000Z');

  describe('parseValidDate', () => {
    it('parses valid ISO timestamps, calendar dates, Date instances, and legacy strings', () => {
      expect(parseValidDate('2026-12-04T10:30:00.000Z')?.toISOString()).toBe(
        '2026-12-04T10:30:00.000Z',
      );
      expect(parseValidDate('2026-12-04')?.toISOString()).toBe('2026-12-04T00:00:00.000Z');
      expect(parseValidDate('2026-12-04T14')?.toISOString()).toBe('2026-12-04T14:00:00.000Z');
      expect(parseValidDate('1970-01-01T00:00:00.000Z')?.toISOString()).toBe(
        '1970-01-01T00:00:00.000Z',
      );
      expect(parseValidDate(new Date('2019-06-15T00:00:00.000Z'))?.toISOString()).toBe(
        '2019-06-15T00:00:00.000Z',
      );
      expect(parseValidDate('Dec 5, 2023')).not.toBeNull();
    });

    it('rejects empty, invalid, nullish, and impossible calendar dates without throwing', () => {
      expect(parseValidDate('')).toBeNull();
      expect(parseValidDate('   ')).toBeNull();
      expect(parseValidDate('not-a-date')).toBeNull();
      expect(parseValidDate('2026-02-30')).toBeNull();
      expect(parseValidDate('2026-13-01')).toBeNull();
      expect(parseValidDate(new Date('invalid'))).toBeNull();
      expect(parseValidDate(null)).toBeNull();
      expect(parseValidDate(undefined)).toBeNull();
      expect(parseValidDate(Number.NaN)).toBeNull();
    });
  });

  describe('formatInsightDate and formatDateWithFormatter', () => {
    it('formats valid, legacy, and UTC calendar dates and falls back on invalid input', () => {
      expect(formatInsightDate('2026-12-04', 'en', { timeZone: 'UTC' })).toBe('Dec 4, 2026');
      expect(formatInsightDate('1970-01-01T00:00:00.000Z', 'en', { timeZone: 'UTC' })).toBe(
        'Jan 1, 1970',
      );
      expect(formatInsightDate('2019-06-15T12:00:00.000Z', 'en', { timeZone: 'UTC' })).toBe(
        'Jun 15, 2019',
      );
      expect(formatInsightDate('', 'en')).toBe(DATE_FALLBACK);
      expect(formatInsightDate('invalid-date', 'en')).toBe(DATE_FALLBACK);
      expect(formatInsightDate('2026-02-30', 'en')).toBe(DATE_FALLBACK);
      expect(formatInsightDate(null, 'en')).toBe(DATE_FALLBACK);

      const utcFormatter = new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      });
      expect(formatDateWithFormatter('2026-12-04', utcFormatter)).toBe('Dec 4, 2026');
      expect(formatDateWithFormatter('', utcFormatter)).toBe(DATE_FALLBACK);
      expect(formatDateWithFormatter('bad', utcFormatter)).toBe(DATE_FALLBACK);
    });
  });

  describe('formatRecentChatDate', () => {
    it('returns fallback for invalid, empty, or nullish dates', () => {
      expect(formatRecentChatDate('', 'en', referenceNow)).toBe(DATE_FALLBACK);
      expect(formatRecentChatDate('   ', 'en', referenceNow)).toBe(DATE_FALLBACK);
      expect(formatRecentChatDate('not-a-date', 'en', referenceNow)).toBe(DATE_FALLBACK);
      expect(formatRecentChatDate('2026-02-30', 'en', referenceNow)).toBe(DATE_FALLBACK);
      expect(formatRecentChatDate(null, 'en', referenceNow)).toBe(DATE_FALLBACK);
    });

    it('formats past normal and legacy dates accurately', () => {
      expect(formatRecentChatDate('2026-12-04T11:59:30.000Z', 'en', referenceNow)).toBe(
        'this minute',
      );
      expect(formatRecentChatDate('2026-12-04T11:55:00.000Z', 'en', referenceNow)).toBe('5m ago');
      expect(formatRecentChatDate('2026-12-04T09:00:00.000Z', 'en', referenceNow)).toBe('3h ago');
      expect(formatRecentChatDate('2026-12-02T12:00:00.000Z', 'en', referenceNow)).toBe('2d ago');
      expect(formatRecentChatDate('2026-11-10T12:00:00.000Z', 'en', referenceNow)).toMatch(
        /Nov 10/,
      );
      expect(formatRecentChatDate('2019-06-15T12:00:00.000Z', 'en', referenceNow)).toMatch(
        /Jun 15, 2019/,
      );
      expect(formatRecentChatDate('1970-01-01T12:00:00.000Z', 'en', referenceNow)).toMatch(
        /Jan 1, 1970/,
      );
    });

    it('treats minor clock skew as now and formats bounded and distant future dates accurately', () => {
      expect(formatRecentChatDate('2026-12-04T12:00:30.000Z', 'en', referenceNow)).toBe(
        'this minute',
      );
      expect(formatRecentChatDate('2026-12-04T12:05:00.000Z', 'en', referenceNow)).toBe('in 5m');
      expect(formatRecentChatDate('2026-12-04T14:00:00.000Z', 'en', referenceNow)).toBe('in 2h');
      expect(formatRecentChatDate('2026-12-07T12:00:00.000Z', 'en', referenceNow)).toBe('in 3d');
      expect(formatRecentChatDate('2026-12-20T12:00:00.000Z', 'en', referenceNow)).toMatch(
        /Dec 20/,
      );
      expect(formatRecentChatDate('2027-01-15T12:00:00.000Z', 'en', referenceNow)).toMatch(
        /Jan 15, 2027/,
      );
    });
  });
});
