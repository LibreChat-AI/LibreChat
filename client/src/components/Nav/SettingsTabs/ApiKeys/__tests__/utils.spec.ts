import {
  formatDate,
  EXPIRY_NEVER,
  DEFAULT_EXPIRY,
  parseValidDate,
  getExpiryStatus,
  computeExpiresAt,
  formatRelativeTime,
} from '../utils';

describe('computeExpiresAt', () => {
  it('returns null for the never option', () => {
    expect(computeExpiresAt(EXPIRY_NEVER)).toBeNull();
  });

  it('returns an ISO date the given number of days ahead', () => {
    const result = computeExpiresAt('7');
    expect(result).not.toBeNull();
    const diffDays = (new Date(result as string).getTime() - Date.now()) / 86400000;
    expect(diffDays).toBeGreaterThan(6.9);
    expect(diffDays).toBeLessThanOrEqual(7.1);
  });

  it('returns null for non-numeric input', () => {
    expect(computeExpiresAt('abc')).toBeNull();
  });
});

describe('parseValidDate', () => {
  it('returns a valid Date for an ISO string', () => {
    expect(parseValidDate('2026-06-01T00:00:00Z')?.toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });

  it('returns null for missing or invalid strings', () => {
    expect(parseValidDate(undefined)).toBeNull();
    expect(parseValidDate(null)).toBeNull();
    expect(parseValidDate('')).toBeNull();
    expect(parseValidDate('not-a-date')).toBeNull();
  });
});

describe('getExpiryStatus', () => {
  const now = new Date('2026-06-13T12:00:00Z');

  it('returns null when there is no expiration', () => {
    expect(getExpiryStatus(undefined, now)).toBeNull();
  });

  it('returns null for invalid expiration or reference date', () => {
    expect(getExpiryStatus('not-a-date', now)).toBeNull();
    expect(getExpiryStatus('2026-06-18T12:00:00Z', new Date('invalid'))).toBeNull();
  });

  it('returns null when expiration is more than 14 days away', () => {
    expect(getExpiryStatus('2026-12-01T00:00:00Z', now)).toBeNull();
  });

  it('returns expiring with day count within 14 days', () => {
    expect(getExpiryStatus('2026-06-18T12:00:00Z', now)).toEqual({ state: 'expiring', days: 5 });
  });

  it('returns expired for past dates', () => {
    expect(getExpiryStatus('2026-06-01T00:00:00Z', now)).toEqual({ state: 'expired' });
  });
});

describe('formatDate', () => {
  it('formats a valid ISO date', () => {
    expect(formatDate('2026-06-01T12:00:00Z', 'en-US')).toContain('2026');
  });

  it('respects the requested locale and normalizes underscore tags', () => {
    const german = formatDate('2023-12-05T12:00:00Z', 'de_DE');
    expect(german).toContain('Dez');
    expect(german).toContain('2023');
  });

  it('falls back cleanly when given an invalid locale tag', () => {
    expect(formatDate('2026-06-01T12:00:00Z', 'not_a_valid_locale!!!')).toContain('2026');
  });

  it('returns an empty string for invalid input', () => {
    expect(formatDate('garbage')).toBe('');
  });
});

describe('formatRelativeTime', () => {
  const now = new Date('2026-06-13T12:00:00Z');

  it('formats past timestamps in the requested locale', () => {
    expect(formatRelativeTime('2026-06-10T12:00:00Z', 'en', now)).toBe('3 days ago');
    expect(formatRelativeTime('2026-06-10T12:00:00Z', 'de', now)).toMatch(/vor 3 Tagen/i);
  });

  it('treats minor future clock skew under one minute as now', () => {
    expect(formatRelativeTime('2026-06-13T12:00:30Z', 'en', now)).toBe('now');
    expect(formatRelativeTime('2026-06-13T12:00:30Z', 'de', now)).toBe('jetzt');
  });

  it('renders far-future timestamps as a localized date instead of future relative copy', () => {
    const result = formatRelativeTime('2026-06-16T12:00:00Z', 'en-US', now);
    expect(result).toBe(formatDate('2026-06-16T12:00:00Z', 'en-US'));
    expect(result).not.toMatch(/\bin\b/i);
  });

  it('returns an empty string for invalid timestamps or reference dates', () => {
    expect(formatRelativeTime('not-a-date', 'en', now)).toBe('');
    expect(formatRelativeTime('2026-06-10T12:00:00Z', 'en', new Date('invalid'))).toBe('');
  });
});

describe('DEFAULT_EXPIRY', () => {
  it('is 30 days', () => {
    expect(DEFAULT_EXPIRY).toBe('30');
  });
});
