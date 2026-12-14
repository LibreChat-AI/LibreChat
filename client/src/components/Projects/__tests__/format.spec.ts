import {
  formatProjectActivity,
  formatProjectChatDate,
  formatProjectCount,
  getProjectErrorStatus,
  resolveProjectTimestamp,
} from '../format';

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
