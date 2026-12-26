import type { TChatProject } from 'librechat-data-provider';
import {
  formatProjectActivity,
  formatProjectChatDate,
  formatProjectCount,
  formatProjectRelativeDate,
  getNextRelativeDateDelayMs,
  getProjectErrorStatus,
  groupProjectsByDate,
  resolveProjectSortTimestamp,
  resolveProjectTimestamp,
} from '../format';

function makeProject(id: string, overrides: Partial<TChatProject> = {}): TChatProject {
  return {
    _id: id,
    name: `Project ${id}`,
    conversationCount: 0,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('Projects format helpers', () => {
  describe('formatProjectCount', () => {
    it('formats large numbers using the active locale', () => {
      expect(formatProjectCount(1284, 'en-US')).toBe('1,284');
      expect(formatProjectCount(1000000, 'en-US')).toBe('1,000,000');
      expect(formatProjectCount(1284, 'de-DE')).toBe('1.284');
      expect(formatProjectCount(0, 'en-US')).toBe('0');
    });

    it('guards undefined and non-finite inputs', () => {
      expect(formatProjectCount(undefined, 'en-US')).toBe('0');
      expect(formatProjectCount(Number.NaN, 'en-US')).toBe('0');
      expect(formatProjectCount(Number.POSITIVE_INFINITY, 'en-US')).toBe('0');
    });

    it('falls back gracefully when given an invalid locale tag', () => {
      expect(formatProjectCount(1284, 'not_a_valid_locale!!!')).toMatch(/1.?284/);
    });
  });

  describe('resolveProjectTimestamp', () => {
    it('skips absent, blank, invalid, and sentinel epoch timestamps', () => {
      expect(
        resolveProjectTimestamp(
          undefined,
          null,
          '',
          '   ',
          'not-a-date',
          '1970-01-01T00:00:00.000Z',
          '1969-12-31T23:59:59.000Z',
        ),
      ).toBeNull();
    });

    it('returns the first valid post-epoch timestamp', () => {
      const resolved = resolveProjectTimestamp(
        '1970-01-01T00:00:00.000Z',
        'not-a-date',
        '2026-11-28T15:00:00.000Z',
      );
      expect(resolved?.raw).toBe('2026-11-28T15:00:00.000Z');
      expect(resolved?.date.getUTCFullYear()).toBe(2026);
    });
  });

  describe('groupProjectsByDate', () => {
    const now = new Date('2026-12-14T15:00:00.000Z');

    it('groups projects into Today, Previous 7 days, and Older while keeping undated rows in Older', () => {
      const today = makeProject('today', { lastConversationAt: '2026-12-14T13:00:00.000Z' });
      const yesterday = makeProject('yesterday', {
        lastConversationAt: '2026-12-13T12:00:00.000Z',
      });
      const fiveDaysAgo = makeProject('week', { lastConversationAt: '2026-12-09T12:00:00.000Z' });
      const older = makeProject('older', { lastConversationAt: '2026-11-12T12:00:00.000Z' });
      const sentinel = makeProject('sentinel', {
        lastConversationAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '1970-01-01T00:00:00.000Z',
        createdAt: '',
      });

      const groups = groupProjectsByDate(
        [today, yesterday, fiveDaysAgo, older, sentinel],
        'lastConversationAt',
        now,
      );

      expect(groups.map((g) => [g.key, g.projects.map((p) => p._id)])).toEqual([
        ['com_ui_date_today', ['today']],
        ['com_ui_date_previous_7_days', ['yesterday', 'week']],
        ['com_ui_date_older', ['older', 'sentinel']],
      ]);
    });

    it('uses createdAt when sorting by created date', () => {
      const createdToday = makeProject('c1', {
        lastConversationAt: '2026-10-01T10:00:00.000Z',
        createdAt: '2026-12-14T10:00:00.000Z',
      });
      const groups = groupProjectsByDate([createdToday], 'createdAt', now);
      expect(groups).toEqual([{ key: 'com_ui_date_today', projects: [createdToday] }]);
      expect(resolveProjectSortTimestamp(createdToday, 'createdAt')?.raw).toBe(
        '2026-12-14T10:00:00.000Z',
      );
    });
  });

  describe('formatProjectRelativeDate', () => {
    const now = new Date('2026-12-14T15:00:00.000Z');
    const options = {
      locale: 'en-US',
      now,
      justNowLabel: 'just now',
      yesterdayLabel: 'Yesterday',
    };

    it('uses the current locale after switching languages and falling back from an invalid tag', () => {
      const earlier = new Date(2025, 11, 31, 23, 55);
      const noon = new Date(2026, 11, 14, 12);
      const recent = new Date(noon.getTime() - 5 * 60_000);
      for (const locale of ['de-DE', 'invalid_tag', 'ja-JP', 'de-DE']) {
        const expected = locale === 'invalid_tag' ? undefined : locale;
        const label = (date: Date) =>
          formatProjectRelativeDate(
            { date, raw: date.toISOString() },
            { ...options, now: noon, locale },
          )?.label;
        expect(label(recent)).toBe(
          new Intl.RelativeTimeFormat(expected, { style: 'narrow' }).format(-5, 'minute'),
        );
        expect(label(earlier)).toBe(
          new Intl.DateTimeFormat(expected, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          }).format(earlier),
        );
      }
    });

    it('formats today, yesterday, previous 7 days, same-year, and earlier-year timestamps', () => {
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-12-14T14:59:40.000Z'), options)
          ?.label,
      ).toBe('just now');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-12-14T14:45:00.000Z'), options)
          ?.label,
      ).toBe('15m ago');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-12-14T13:00:00.000Z'), options)
          ?.label,
      ).toBe('2h ago');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-12-13T12:00:00.000Z'), options)
          ?.label,
      ).toBe('Yesterday');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-12-10T12:00:00.000Z'), options)
          ?.label,
      ).toBe('Thu');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2026-11-12T12:00:00.000Z'), options)
          ?.label,
      ).toBe('Nov 12');
      expect(
        formatProjectRelativeDate(resolveProjectTimestamp('2025-09-04T12:00:00.000Z'), options)
          ?.label,
      ).toBe('Sep 4, 2025');
      expect(formatProjectRelativeDate(null, options)).toBeNull();
    });
  });

  describe('getNextRelativeDateDelayMs', () => {
    const now = new Date('2026-12-14T15:00:00.000Z');

    it('returns the earliest boundary delay among same-day timestamps and null for older rows', () => {
      expect(
        getNextRelativeDateDelayMs([resolveProjectTimestamp('2026-12-14T14:59:40.000Z')], now),
      ).toBe(40_000);
      expect(
        getNextRelativeDateDelayMs([resolveProjectTimestamp('2026-12-14T14:58:25.000Z')], now),
      ).toBe(25_000);
      expect(
        getNextRelativeDateDelayMs([resolveProjectTimestamp('2026-12-14T13:30:00.000Z')], now),
      ).toBe(1_800_000);
      expect(
        getNextRelativeDateDelayMs(
          [
            resolveProjectTimestamp('2026-12-14T13:30:00.000Z'),
            resolveProjectTimestamp('2026-12-14T14:59:40.000Z'),
          ],
          now,
        ),
      ).toBe(40_000);
      expect(
        getNextRelativeDateDelayMs(
          [resolveProjectTimestamp('2026-12-13T12:00:00.000Z'), null],
          now,
        ),
      ).toBeNull();
    });
  });

  describe('formatProjectActivity', () => {
    it('falls through epoch sentinel lastConversationAt to valid updatedAt', () => {
      const result = formatProjectActivity(
        {
          lastConversationAt: '1970-01-01T00:00:00.000Z',
          updatedAt: '2026-11-28T15:00:00.000Z',
          createdAt: '2026-10-01T12:00:00.000Z',
        },
        'en-US',
      );
      expect(result).toEqual({
        raw: '2026-11-28T15:00:00.000Z',
        label: 'Nov 28, 2026',
      });
    });

    it('returns null when every timestamp is absent, invalid, or epoch', () => {
      expect(
        formatProjectActivity(
          {
            lastConversationAt: '1970-01-01T00:00:00.000Z',
            updatedAt: 'invalid',
            createdAt: '',
          },
          'en-US',
        ),
      ).toBeNull();
    });
  });

  describe('formatProjectChatDate', () => {
    it('omits epoch and invalid timestamps instead of rendering 1970 or Invalid Date', () => {
      expect(
        formatProjectChatDate(
          { updatedAt: '1970-01-01T00:00:00.000Z', createdAt: 'not-a-date' },
          'en-US',
          false,
        ),
      ).toBe('');
    });

    it('formats valid timestamps cleanly', () => {
      const formatted = formatProjectChatDate(
        { updatedAt: '2026-12-01T10:30:00.000Z', createdAt: '2026-12-01T10:00:00.000Z' },
        'en-US',
        false,
      );
      expect(formatted).toContain('2026');
      expect(formatted).not.toContain('Invalid Date');
    });
  });

  describe('getProjectErrorStatus', () => {
    it('reads status from plain status objects and response-shaped errors', () => {
      expect(getProjectErrorStatus({ status: 403 })).toBe(403);
      expect(getProjectErrorStatus({ response: { status: 404 } })).toBe(404);
      expect(getProjectErrorStatus({ response: { status: 500 } })).toBe(500);
      expect(getProjectErrorStatus(new Error('network'))).toBeUndefined();
      expect(getProjectErrorStatus(null)).toBeUndefined();
    });
  });
});
