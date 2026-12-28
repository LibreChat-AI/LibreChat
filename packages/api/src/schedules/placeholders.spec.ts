import { renderSchedulePrompt } from './placeholders';

/** 2026-12-01 at 14:05 UTC, a Tuesday. */
const at = new Date(Date.UTC(2026, 11, 1, 14, 5));

describe('renderSchedulePrompt', () => {
  it('fills each field for the occurrence in the schedule’s timezone', () => {
    expect(
      renderSchedulePrompt('Digest for {{weekday}} {{date}} at {{time}} ({{schedule}})', {
        at,
        timezone: 'America/New_York',
        name: 'Morning digest',
      }),
    ).toBe('Digest for Tuesday 2026-12-01 at 09:05 (Morning digest)');
  });

  it('crosses the date line with the timezone', () => {
    expect(
      renderSchedulePrompt('{{date}} {{weekday}} {{time}}', {
        at: new Date(Date.UTC(2026, 11, 1, 23, 30)),
        timezone: 'Asia/Tokyo',
        name: 'x',
      }),
    ).toBe('2026-12-02 Wednesday 08:30');
  });

  it('reads midnight as 00, not 24', () => {
    expect(
      renderSchedulePrompt('{{time}}', {
        at: new Date(Date.UTC(2026, 11, 1, 0, 0)),
        timezone: 'UTC',
        name: 'x',
      }),
    ).toBe('00:00');
  });

  it('leaves a name it does not know as written, and spacing inside braces is allowed', () => {
    expect(
      renderSchedulePrompt('{{ date }} {{ticket}} {{repo}}', { at, timezone: 'UTC', name: 'x' }),
    ).toBe('2026-12-01 {{ticket}} {{repo}}');
  });

  it('never reads a filled value for placeholders again', () => {
    expect(
      renderSchedulePrompt('{{schedule}}', { at, timezone: 'UTC', name: 'Report {{date}}' }),
    ).toBe('Report {{date}}');
  });

  it('tells a late run its planned time, in its own zone, and how late it is', () => {
    const run = (minutes: number, prompt = 'Call {{weekday}}') =>
      renderSchedulePrompt(prompt, {
        at,
        timezone: 'Europe/Berlin',
        name: 'x',
        startedAt: new Date(at.getTime() + minutes * 60_000),
      });
    expect(run(4)).toBe('Call Tuesday');
    expect(run(200)).toBe(
      'Call Tuesday\n\n[This run was planned for 2026-12-01 15:05 (Europe/Berlin) and starts 3 h 20 min late.]',
    );
    expect(run(60, 'Call')).toContain('starts 1 h late.]');
  });

  it('falls back to UTC for a timezone it cannot read, and sends a plain prompt as it is', () => {
    expect(renderSchedulePrompt('{{time}}', { at, timezone: 'Not/AZone', name: 'x' })).toBe(
      '14:05',
    );
    expect(renderSchedulePrompt('No fields here', { at, timezone: 'UTC', name: 'x' })).toBe(
      'No fields here',
    );
  });
});
