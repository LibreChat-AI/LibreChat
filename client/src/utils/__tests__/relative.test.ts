import { formatTimeAgo } from '../relative';

const now = Date.UTC(2026, 0, 10, 12, 0, 0);

describe('formatTimeAgo', () => {
  it('names the largest whole unit in the given language', () => {
    expect(formatTimeAgo(new Date(now - 3 * 24 * 60 * 60 * 1000), now, 'en')).toBe('3 days ago');
    expect(formatTimeAgo(new Date(now - 2 * 60 * 60 * 1000), now, 'en')).toBe('2 hours ago');
    expect(formatTimeAgo(new Date(now - 3 * 24 * 60 * 60 * 1000), now, 'de')).toBe('vor 3 Tagen');
  });

  it('says now for under a minute', () => {
    expect(formatTimeAgo(new Date(now - 10 * 1000), now, 'en')).toBe('now');
  });
});
