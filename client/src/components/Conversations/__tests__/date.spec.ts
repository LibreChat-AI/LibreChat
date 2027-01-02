import { formatChatDate } from '../date';

const now = new Date(2026, 11, 20, 14, 0);
const label = (date: Date, at = now) =>
  formatChatDate(
    { raw: date.toISOString(), date },
    { locale: 'en', now: at, justNowLabel: 'Just now', yesterdayLabel: 'Yesterday' },
  )?.label.toLowerCase();

describe('formatChatDate', () => {
  it.each([
    ['moments ago', new Date(2026, 11, 20, 13, 59, 40), 'just now'],
    ['minutes ago', new Date(2026, 11, 20, 13, 55), '5 minutes ago'],
    ['hours ago today', new Date(2026, 11, 20, 12, 0), '2 hours ago'],
    ['late last night, fewer than 24 hours ago', new Date(2026, 11, 19, 23, 30), 'yesterday'],
    ['within the week', new Date(2026, 11, 17, 9, 0), '3 days ago'],
    ['a week ago', new Date(2026, 11, 13, 14, 0), '7 days ago'],
    ['before that', new Date(2026, 11, 12, 14, 0), 'dec 12'],
    ['a year ago', new Date(2025, 11, 8, 9, 0), 'dec 8, 2025'],
  ])('words a chat from %s', (_, date, expected) => {
    expect(label(date)).toBe(expected);
  });

  it('leaves the year out in January for a chat from December', () => {
    expect(label(new Date(2026, 11, 8), new Date(2027, 0, 20))).toBe('dec 8');
  });

  it('has nothing to say about a chat without a time', () => {
    expect(
      formatChatDate(null, {
        now,
        locale: 'en',
        justNowLabel: 'Just now',
        yesterdayLabel: 'Yesterday',
      }),
    ).toBeNull();
  });
});
