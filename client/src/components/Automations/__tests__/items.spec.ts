import type { ConnectionChoice, Subscription, TSchedule } from 'librechat-data-provider';
import type { MissingServer } from '~/components/SidePanel/Schedules/useMissingServers';
import type { LocalizeFunction } from '~/common';
import { eventItem, filterItems, groupItems, scheduleItem, subscriptionTitle } from '../items';

const localize = ((key: string, values?: Record<string, string | number>) => {
  if (values == null) {
    return key;
  }
  return `${key}:${JSON.stringify(values)}`;
}) as unknown as LocalizeFunction;

const baseSchedule: TSchedule = {
  id: 'sched-1',
  user: 'user-1',
  name: 'Morning briefing',
  prompt: 'Summarize overnight updates',
  agent_id: 'agent-1',
  cadence: { frequency: 'weekdays', hour: 8, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: true,
  configRevision: 1,
  runCount: 2,
  failureCount: 0,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const baseSubscription: Subscription = {
  id: 'sub-1',
  user: 'user-1',
  connection: 'conn-1',
  agentId: 'agent-2',
  events: ['github.issues.opened'],
  target: 'new',
  prompt: 'Triage new issues',
  actors: 'write',
  bots: false,
  watch: false,
  enabled: true,
  revision: 1,
};

const connections: ConnectionChoice[] = [
  {
    id: 'conn-1',
    provider: 'github',
    account: 'acme-org',
    status: 'active',
  },
];

describe('Automations items', () => {
  it('derives subscription titles from event labels', () => {
    expect(
      subscriptionTitle(
        { events: ['github.issues.opened', 'github.pull_request_review.submitted'] },
        localize,
      ),
    ).toBe('com_ui_events_type_github_issue_opened, com_ui_events_type_review');
  });

  it('names a subscription an agent made for what chats follow under it', () => {
    expect(subscriptionTitle({ events: ['github.issues.closed'], madeBy: 'agent' }, localize)).toBe(
      'com_ui_events_followed_title',
    );
  });

  it('asks for no attention to a follow that runs without tools, as it was approved', () => {
    const attention = (madeBy: Subscription['madeBy'], state: 'missing' | 'changed') =>
      eventItem(
        { ...baseSubscription, ...(madeBy != null && { madeBy }) },
        connections,
        ['write', 'any'],
        (c) => c.provider,
        localize,
        { state },
      ).attention;
    expect(attention('agent', 'missing')).toBeUndefined();
    expect(attention('agent', 'changed')).toBeDefined();
    expect(attention(undefined, 'missing')).toBeDefined();
  });

  describe('tool access about to end', () => {
    const HOUR = 3_600_000;
    const event = (endsAt: number, overrides: Partial<Subscription> = {}, givenAt?: number) =>
      eventItem(
        { ...baseSubscription, ...overrides },
        connections,
        ['write', 'any'],
        (c) => c.provider,
        localize,
        { state: 'active', endsAt, givenAt },
      ).attention?.label;
    const timed = (endsAt: number, overrides: Partial<TSchedule> = {}, givenAt?: number) =>
      scheduleItem(
        {
          ...baseSchedule,
          accessEndsAt: new Date(endsAt).toISOString(),
          ...(givenAt != null && { accessGivenAt: new Date(givenAt).toISOString() }),
          ...overrides,
        },
        localize,
        'en',
        true,
        0,
      ).attention?.label;

    it.each([
      ['schedule', timed],
      ['event', event],
    ])('is told a day before, and once it has ended, for a %s', (_kind, label) => {
      expect(label(Date.now() + 25 * HOUR)).toBeUndefined();
      expect(label(Date.now() + 23 * HOUR)).toBe('com_ui_automations_access_ends_soon');
      expect(label(Date.now() - 1)).toBe('com_ui_events_grant_expired');
      // Paused by its owner: nothing runs, so nothing is asked of them.
      expect(label(Date.now() - 1, { enabled: false })).toBeUndefined();
    });

    it.each([
      ['schedule', timed],
      ['event', event],
    ])('says nothing of a %s just given a day, until its last quarter', (_kind, label) => {
      const at = (left: number, length: number) => {
        const endsAt = Date.now() + left * HOUR;
        return label(endsAt, {}, endsAt - length * HOUR);
      };
      expect(at(24, 24)).toBeUndefined();
      expect(at(7, 24)).toBeUndefined();
      expect(at(5, 24)).toBe('com_ui_automations_access_ends_soon');
      // A week is still told of a day before, not a quarter of a week.
      expect(at(25, 168)).toBeUndefined();
      expect(at(23, 168)).toBe('com_ui_automations_access_ends_soon');
    });

    it('names an ended grant the same way when the server says it has ended', () => {
      const { attention } = eventItem(
        baseSubscription,
        connections,
        ['write', 'any'],
        (c) => c.provider,
        localize,
        { state: 'expired' },
      );
      expect(attention?.label).toBe('com_ui_events_grant_expired');
    });

    it('asks nothing about a run that failed for ended access once it is given again', () => {
      const expired = {
        server: 'warehouse',
        status: 'mcp_reauth_required',
        reason: 'consent_expired',
      } as const;
      const failed = (mcp: NonNullable<TSchedule['lastRun']>['mcp']): Partial<TSchedule> => ({
        lastRun: { status: 'error', firedAt: '2026-12-01T08:00:00Z', mcp },
      });
      const later = Date.now() + 100 * HOUR;
      expect(timed(later, failed([expired]))).toBeUndefined();
      expect(timed(Date.now() - 1, failed([expired]))).toBe('com_ui_automations_result_failed');
      expect(
        timed(later, failed([expired, { server: 'mail', status: 'mcp_reauth_required' }])),
      ).toBe('com_ui_automations_result_failed');
    });

    it('does not hide what went wrong in the last run', () => {
      const lastRun = { status: 'error', firedAt: '2026-12-01T08:00:00Z' } as const;
      expect(timed(Date.now() - 1, { lastRun })).toBe('com_ui_automations_result_failed');
    });
  });

  it('keeps a failed schedule under Needs attention while its next run waits', () => {
    const waiting: TSchedule = {
      ...baseSchedule,
      waiting: true,
      nextRunAt: '2026-12-01T08:00:00Z',
    };
    const failed = scheduleItem(
      { ...waiting, lastRun: { status: 'error', firedAt: '2026-11-30T08:00:00Z' } },
      localize,
      'en',
      true,
      0,
    );

    expect(groupItems([failed]).attention).toHaveLength(1);
    expect(failed.attention?.label).toBe('com_ui_automations_result_failed');
    expect(scheduleItem(waiting, localize, 'en', true, 0)).toMatchObject({
      attention: undefined,
      next: 'com_ui_automations_result_waiting',
    });
  });

  it('places failed schedules and suspended subscriptions into Needs attention', () => {
    const healthySchedule = scheduleItem(baseSchedule, localize, 'en', true, 0);
    const failedSchedule = scheduleItem(
      {
        ...baseSchedule,
        id: 'sched-2',
        lastRun: { status: 'error', firedAt: '2026-12-01T08:00:00Z' },
      },
      localize,
      'en',
      true,
      0,
    );
    const healthyEvent = eventItem(
      baseSubscription,
      connections,
      ['write', 'any'],
      (c) => `${c.provider} · ${c.account}`,
      localize,
    );
    const suspendedEvent = eventItem(
      {
        ...baseSubscription,
        id: 'sub-2',
        enabled: false,
        suspended: { reason: 'failures', at: '2026-12-01T09:00:00Z', failures: 5 },
      },
      connections,
      ['write', 'any'],
      (c) => `${c.provider} · ${c.account}`,
      localize,
    );

    const grouped = groupItems([healthySchedule, failedSchedule, healthyEvent, suspendedEvent]);
    expect(grouped.attention.map((i) => i.id)).toEqual(['sched-2', 'sub-2']);
    expect(grouped.schedules.map((i) => i.id)).toEqual(['sched-1']);
    expect(grouped.events.map((i) => i.id)).toEqual(['sub-1']);
    expect(suspendedEvent.enabled).toBe(false);
    expect(suspendedEvent.attention?.tone).toBe('error');
  });

  it('shows a finished schedule as done and a missed one as needing attention', () => {
    const at = '2026-12-01T08:00:00Z';
    const once: TSchedule = {
      ...baseSchedule,
      cadence: { frequency: 'once', at },
      enabled: false,
      finishedAt: at,
    };
    const done = scheduleItem(
      { ...once, lastRun: { status: 'success', firedAt: at } },
      localize,
      'en',
      true,
      0,
    );
    const missed = scheduleItem({ ...once, disabledReason: 'missed' }, localize, 'en', true, 0);
    expect(done.when).toContain('com_ui_schedule_runs_once');
    expect(done).toMatchObject({ finished: true, next: 'com_ui_schedule_finished' });
    expect(done.attention).toBeUndefined();
    expect(missed.attention).toMatchObject({
      tone: 'error',
      label: 'com_ui_automations_result_missed',
    });
  });

  it('filters by query across name, agent name, and source, plus optional agent filter', () => {
    const s = scheduleItem(baseSchedule, localize, 'en', true, 0);
    const e = eventItem(
      baseSubscription,
      connections,
      ['write', 'any'],
      (c) => `${c.provider} · ${c.account}`,
      localize,
    );
    const nameOf = (id: string) => (id === 'agent-1' ? 'Daily Digest' : 'PR Reviewer');

    expect(filterItems([s, e], 'digest', nameOf).map((i) => i.id)).toEqual(['sched-1']);
    expect(filterItems([s, e], 'acme-org', nameOf).map((i) => i.id)).toEqual(['sub-1']);
    expect(filterItems([s, e], '', nameOf, 'agent-2').map((i) => i.id)).toEqual(['sub-1']);
    expect(filterItems([s, e], 'nonexistent', nameOf)).toEqual([]);
  });

  it.each([
    ['missed', 'com_ui_automations_result_missed'],
    ['skipped_balance', 'com_ui_automations_result_skipped'],
    ['requires_action', 'com_ui_automations_state_attention'],
  ] as const)('names a last run that was %s on its row', (status, label) => {
    const item = scheduleItem(
      { ...baseSchedule, lastRun: { status, firedAt: '2026-12-02T08:00:00Z' } },
      localize,
      'en',
      true,
      0,
    );
    expect(item.attention).toMatchObject({ tone: 'warning', label });
  });
});

const missingOf = (name?: string, over: Partial<MissingServer> = {}): MissingServer | undefined =>
  name == null
    ? undefined
    : { server: 'clickstack', name, status: 'mcp_unavailable' as const, ...over };

describe('what a schedule says about the server it misses', () => {
  const connect = { kind: 'connect', label: 'com_ui_mcp_sign_in' } as const;
  const lastRun = { status: 'success' as const, firedAt: '2026-12-25T14:03:25Z' };
  const item = (over: Partial<MissingServer>, schedule: Partial<TSchedule> = {}) =>
    scheduleItem(
      { ...baseSchedule, lastRun, ...schedule },
      localize,
      'en-US',
      false,
      0,
      missingOf('ClickStack', over),
    );

  it.each([
    ['a sign-in', { status: 'mcp_reauth_required', step: connect }, 'sign_in_server', 'warning'],
    [
      'its settings',
      {
        status: 'mcp_configuration_missing',
        step: { kind: 'configure', label: 'com_ui_schedule_mcp_set_up' },
      },
      'set_up_server',
      'warning',
    ],
    [
      'a refusal only others can lift',
      { status: 'mcp_reauth_required' },
      'missed_server',
      'warning',
    ],
    ['nothing more', { back: true }, 'server_back', 'success'],
  ] as const)('names %s', (_name, over, key, tone) => {
    const { note, attention } = item(over);
    expect(note).toBe(`com_ui_automations_${key}:{"0":"ClickStack"}`);
    expect(attention).toMatchObject({ tone, label: note });
  });

  it('says a run failed before it names a server, and offers no step for one', () => {
    const failed = item({ step: connect }, { lastRun: { ...lastRun, status: 'error' } });
    expect(failed.attention?.tone).toBe('error');
    expect(failed.note).toBeUndefined();
    expect(failed.missing).toBeUndefined();
  });

  it('names the sign-in that turned a schedule off, only where its owner can give it', () => {
    const off = { enabled: false, disabledReason: 'mcp_reauth_required' } as const;
    const over = { status: 'mcp_reauth_required', step: connect } as const;
    expect(item(over, off).note).toBe('com_ui_automations_sign_in_server:{"0":"ClickStack"}');
    expect(item({ status: 'mcp_reauth_required' }, off).attention?.tone).toBe('error');
  });
});

describe('a schedule whose last run missed a server', () => {
  const lastRun = { status: 'success' as const, firedAt: '2026-12-25T14:03:25Z' };
  const item = (name?: string) =>
    scheduleItem({ ...baseSchedule, lastRun }, localize, 'en-US', false, 0, missingOf(name));

  it('names the server while it is not back, and asks for nothing once it is', () => {
    expect(item('ClickStack').attention).toMatchObject({
      tone: 'warning',
      label: 'com_ui_automations_missed_server:{"0":"ClickStack"}',
    });
    expect(item('ClickStack').note).toBe('com_ui_automations_missed_server:{"0":"ClickStack"}');
    expect(item().note).toBeUndefined();
    expect(groupItems([item('ClickStack')]).attention).toHaveLength(1);
    expect(item().attention).toBeUndefined();
  });
});

describe('a schedule whose run waits for a server, or was skipped for one', () => {
  const mcpWait = { servers: ['clickstack'], until: '2026-12-25T14:05:00Z' };
  const item = (over: Partial<TSchedule>, name?: string) =>
    scheduleItem({ ...baseSchedule, ...over }, localize, 'en-US', false, 0, missingOf(name));

  it('names the server it waits for, which asks for no attention', () => {
    const waits = item({ waiting: true, mcpWait }, 'ClickStack');
    expect(waits.note).toBe('com_ui_automations_waiting_server:{"0":"ClickStack"}');
    expect(waits.attention).toBeUndefined();
  });

  it('asks for attention when it was skipped by itself, not when its owner chose to', () => {
    const lastRun = { status: 'skipped_mcp' as const, firedAt: '2026-12-25T14:05:25Z' };
    const missed = { server: 'clickstack', status: 'mcp_unavailable', skipped: true } as const;
    const skipped = item({ lastRun: { ...lastRun, mcp: [missed] } }, 'ClickStack');
    expect(skipped.note).toBe('com_ui_automations_skipped_server:{"0":"ClickStack"}');
    expect(skipped.attention).toBeDefined();
    expect(item({ lastRun }).attention).toBeUndefined();
  });
});

describe('a schedule with a first day or a number of runs', () => {
  const item = (over: Partial<TSchedule>) =>
    scheduleItem({ ...baseSchedule, ...over }, localize, 'en-US', false, 0);
  const startsAt = '2099-01-15T00:00:00.000Z';
  const nextRunAt = '2099-01-15T08:00:00.000Z';

  it('says when it starts in place of its next run, and only there', () => {
    const waits = item({ startsAt, nextRunAt });
    expect(waits.next).toBe('com_ui_schedule_starts_on:{"date":"Jan 15, 2099"}');
    const soon = item({ startsAt: new Date(Date.now() + 40 * 24 * 36e5).toISOString() });
    expect(soon.next).toMatch(/"date":"[A-Z][a-z]{2} \d{1,2}"/);
    expect(waits.when).not.toContain('com_ui_schedule_from');
    /** Turned off, its place says so, and the line under the name keeps the day. */
    const off = item({ startsAt, enabled: false });
    expect(off.next).toBeUndefined();
    expect(off.when).toContain('com_ui_schedule_from');
  });

  it('no longer mentions a first day that has come', () => {
    const runs = item({ startsAt: '2026-01-15T00:00:00.000Z', nextRunAt });
    expect(runs.next).not.toContain('com_ui_schedule_starts_on');
    expect(runs.when).not.toContain('com_ui_schedule_from');
  });

  it('counts its runs, also once it has finished', () => {
    const count = 'com_ui_schedule_runs_used:{"count":5,"used":5}';
    const over = { enabled: false, finishedAt: nextRunAt, maxRuns: 5, runsUsed: 5 };
    const finished = item(over);
    expect(finished).toMatchObject({ finished: true, next: 'com_ui_schedule_finished' });
    // First, as a narrow list cuts the rest off.
    expect(finished.when.startsWith(`${count} · `)).toBe(true);
    expect(item({}).when).not.toContain('com_ui_schedule_runs_used');
  });
});
