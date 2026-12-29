/**
 * The time of a schedule that a test starts itself: daily, about half a day from now in New York,
 * which is four or five hours behind UTC. The server's own timer starts whatever is due, so at a
 * fixed hour a schedule would run once more by itself in tests that pass that hour.
 */
export const DAILY = {
  frequency: 'daily',
  hour: (new Date().getUTCHours() + 7) % 24,
  minute: 0,
};
