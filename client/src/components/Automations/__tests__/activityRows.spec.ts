import type { EventActivity, TSchedule, TScheduleRunEntry } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { buildActivityRows, filterActivityRows, providerFromEventType } from '../activityRows';

const localize = ((key: string, values?: Record<string, string | number>) => {
  if (values == null) {
    return key;
  }
  return `${key}:${JSON.stringify(values)}`;
}) as unknown as LocalizeFunction;

const schedulesById = new Map<string, TSchedule>([
  [
    'sched-1',
    {
      id: 'sched-1',
      user: 'user-1',
      name: 'Morning briefing',
      prompt: 'Summarize updates',
      agent_id: 'agent-1',
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      runCount: 2,
      failureCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
  ],
]);

const scheduleRuns: TScheduleRunEntry[] = [
  {
    id: 'run-ok',
    scheduleId: 'sched-1',
    scheduledFor: '2026-12-05T08:00:00Z',
    firedAt: '2026-12-05T08:00:02Z',
    status: 'success',
    conversationId: 'convo-1',
  },
  {
    id: 'run-fail',
    scheduleId: 'sched-deleted',
    scheduledFor: '2026-12-05T07:00:00Z',
    firedAt: '2026-12-05T07:00:01Z',
    status: 'error',
  },
];

const eventEntries: EventActivity[] = [
  {
    id: 'evt-1',
    type: 'github.pull_request_review.submitted',
    receivedAt: '2026-12-05T09:00:00Z',
    label: 'acme/app#42',
    url: 'https://github.com/acme/app/pull/42',
    actor: 'alice',
    outcome: 'queued',
    subscription: 'sub-1',
    agentId: 'agent-2',
    run: {
      status: 'success',
      conversationId: 'convo-2',
      reply: { status: 'sent' },
    },
  },
  {
    id: 'evt-2',
    type: 'linear.issue.create',
    receivedAt: '2026-12-05T06:00:00Z',
    label: 'ENG-12',
    outcome: 'skipped',
    reason: 'condition',
    rule: 1,
    subscription: 'sub-2',
    agentId: 'agent-2',
  },
];

describe('activityRows', () => {
  it('parses provider prefixes safely', () => {
    expect(providerFromEventType('github.issues.opened')).toBe('github');
    expect(providerFromEventType('linear.issue.create')).toBe('linear');
    expect(providerFromEventType('webhook.custom')).toBe('webhook');
    expect(providerFromEventType('unknown.event')).toBeUndefined();
  });

  it('merges schedule runs and event entries newest-first with status buckets and notes', () => {
    const rows = buildActivityRows({
      scheduleRuns,
      schedulesById,
      eventEntries,
      nameOf: (id) => (id === 'agent-1' ? 'Daily Digest' : 'PR Reviewer'),
      localize,
    });

    expect(rows.map((r) => r.id)).toEqual([
      'event:evt-1',
      'schedule:run-ok',
      'schedule:run-fail',
      'event:evt-2',
    ]);
    expect(rows[0]).toMatchObject({
      automationKey: 'event:sub-1',
      provider: 'github',
      bucket: 'success',
      tone: 'success',
      conversationId: 'convo-2',
      url: 'https://github.com/acme/app/pull/42',
      linkLabel: 'acme/app#42',
    });
    expect(rows[1]).toMatchObject({
      automationKey: 'schedule:sched-1',
      name: 'Morning briefing',
      bucket: 'success',
      conversationId: 'convo-1',
    });
    expect(rows[2]).toMatchObject({
      name: 'com_ui_automations_schedule_deleted',
      bucket: 'failed',
      tone: 'error',
      conversationId: undefined,
    });
    expect(rows[3]).toMatchObject({
      provider: 'linear',
      bucket: 'skipped',
      tone: 'warning',
      extraNote: 'com_ui_events_activity_rule:{"0":2}',
    });
  });

  it('shows a run that no process has taken yet as waiting, without a chat', () => {
    const [waiting, refused] = buildActivityRows({
      scheduleRuns: [
        { ...scheduleRuns[0], id: 'run-waits', status: 'started', waiting: true },
        { ...scheduleRuns[1], id: 'run-refused', reason: 'no_access' },
      ],
      schedulesById,
      eventEntries: [],
      nameOf: () => 'Agent',
      localize,
    });
    expect(waiting).toMatchObject({
      statusLabel: 'com_ui_automations_result_waiting',
      bucket: 'progress',
      waits: true,
      conversationId: undefined,
    });
    expect(refused).toMatchObject({
      bucket: 'failed',
      extraNote: 'com_ui_automations_refused_no_access',
    });
  });

  it('labels manual activity without a provider and distinguishes an unconfirmed start', () => {
    const [row] = buildActivityRows({
      scheduleRuns: [],
      schedulesById,
      nameOf: () => 'Agent',
      localize,
      eventEntries: [
        {
          id: 'manual',
          type: 'subscription.manual',
          receivedAt: '2026-12-06T00:00:00Z',
          outcome: 'failed',
          reason: 'manual_unconfirmed',
          subscription: 'sub-1',
        },
      ],
    });
    expect(row).toMatchObject({
      name: 'com_ui_events_manual_activity',
      provider: undefined,
      statusLabel: 'com_ui_events_manual_start_unconfirmed',
      automationKey: 'event:sub-1',
      bucket: 'failed',
      url: undefined,
      conversationId: undefined,
    });
  });

  it('filters by result bucket and automation key (qualified or bare)', () => {
    const rows = buildActivityRows({
      scheduleRuns,
      schedulesById,
      eventEntries,
      nameOf: () => 'Agent',
      localize,
    });

    expect(filterActivityRows(rows, 'failed', 'all').map((r) => r.id)).toEqual([
      'schedule:run-fail',
    ]);
    expect(filterActivityRows(rows, 'skipped', 'all').map((r) => r.id)).toEqual(['event:evt-2']);
    expect(filterActivityRows(rows, 'all', 'schedule:sched-1').map((r) => r.id)).toEqual([
      'schedule:run-ok',
    ]);
    expect(filterActivityRows(rows, 'all', 'sub-1').map((r) => r.id)).toEqual(['event:evt-1']);
  });

  it('notes how late a run started, and nothing for one on time', () => {
    const late = { ...scheduleRuns[0], firedAt: '2026-12-05T11:10:00Z' };
    const [first, second] = buildActivityRows({
      scheduleRuns: [late, scheduleRuns[1]],
      schedulesById,
      eventEntries: [],
      nameOf: () => undefined,
      localize,
      locale: 'en',
    });
    expect(first.extraNote).toBe('com_ui_schedule_ran_late:{"time":"3 hours"}');
    expect(second.extraNote).toBeUndefined();
  });
});

describe('an event run that went without its tools', () => {
  const rowFor = (run: EventActivity['run']) =>
    buildActivityRows({
      scheduleRuns: [],
      schedulesById,
      eventEntries: [{ ...eventEntries[0], run }],
      nameOf: () => undefined,
      localize,
    })[0];

  it('never reads as one that just ran, and says why', () => {
    expect(rowFor({ status: 'success', withheld: 'consent_expired' })).toMatchObject({
      statusLabel: 'com_ui_automations_result_without_tools',
      extraNote: 'com_ui_events_grant_expired',
      tone: 'warning',
      bucket: 'success',
    });
    expect(rowFor({ status: 'success' })).toMatchObject({
      statusLabel: 'com_ui_events_activity_run_success',
      tone: 'success',
    });
  });

  it('leaves out an agent it cannot name instead of showing its id', () => {
    const [run] = buildActivityRows({
      scheduleRuns: [scheduleRuns[0]],
      schedulesById,
      eventEntries: [],
      nameOf: () => undefined,
      localize,
    });
    expect(run.detail).toBe('com_ui_automations_trigger_schedule');
    expect(rowFor({ status: 'success' }).detail).not.toContain(eventEntries[0].agentId);
  });

  it('keeps the result of a run that failed, and no code it has no words for', () => {
    const row = rowFor({ status: 'error', withheld: 'something_new' });
    expect(row.statusLabel).toBe('com_ui_automations_result_failed');
    expect(row.extraNote).toBeUndefined();
  });
});

describe('a skipped run', () => {
  it.each(['skipped_overlap', 'skipped_balance', 'skipped_cap'] as const)(
    'has one short result, and its reason beside the details, for %s',
    (status) => {
      const rows = buildActivityRows({
        scheduleRuns: [{ ...scheduleRuns[0], status }],
        schedulesById,
        eventEntries: [{ ...eventEntries[0], run: { status } }],
        nameOf: () => undefined,
        localize,
      });
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          statusLabel: 'com_ui_automations_result_skipped',
          extraNote: `com_ui_automations_${status}`,
          bucket: 'skipped',
        });
      }
    },
  );
});

describe('an event that got no run', () => {
  const rowFor = (overrides: Partial<EventActivity>) =>
    buildActivityRows({
      scheduleRuns: [],
      schedulesById,
      eventEntries: [{ ...eventEntries[0], run: undefined, ...overrides }],
      nameOf: () => undefined,
      localize,
    })[0];

  it.each(['unfollowed', 'condition', 'watched', 'own', 'queue_full'])(
    'says why in words, not with the code (%s)',
    (reason) => {
      expect(rowFor({ outcome: 'skipped', reason }).extraNote).toBe(`com_ui_events_skip_${reason}`);
    },
  );

  it('does not call an event it gave up on "not queued"', () => {
    expect(rowFor({ outcome: 'failed', reason: 'gave_up' })).toMatchObject({
      statusLabel: 'com_ui_events_activity_run_refused',
      bucket: 'failed',
    });
  });

  it.each(['access_lost', 'account_unlinked', 'account_unset'])(
    'reads as skipped, with why, where its follow is paused (%s)',
    (reason) => {
      expect(rowFor({ outcome: 'queued', run: { status: 'refused', reason } })).toMatchObject({
        statusLabel: 'com_ui_automations_result_skipped',
        extraNote: `com_ui_events_reason_${reason}`,
        bucket: 'skipped',
        waits: false,
      });
    },
  );
});

describe('a missed schedule run', () => {
  const rows = buildActivityRows({
    scheduleRuns: [
      {
        id: 'run-9',
        scheduleId: 'sched-1',
        scheduledFor: '2026-12-02T08:00:00Z',
        firedAt: '2026-12-02T08:00:00Z',
        status: 'missed',
        reason: 'no_capacity',
      },
    ],
    schedulesById,
    eventEntries: [],
    nameOf: () => undefined,
    localize,
  });

  it('reads as missed, with why, at the time it was due', () => {
    expect(rows[0]).toMatchObject({
      statusLabel: 'com_ui_automations_result_missed',
      extraNote: 'com_ui_automations_missed_no_capacity',
      at: '2026-12-02T08:00:00Z',
    });
  });

  it('is found by its own name only', () => {
    expect(filterActivityRows(rows, 'missed', 'all')).toHaveLength(1);
    expect(filterActivityRows(rows, 'skipped', 'all')).toHaveLength(0);
    expect(filterActivityRows(rows, 'failed', 'all')).toHaveLength(0);
  });
});

describe('a run that is not over', () => {
  it('is found under In progress, whatever its own word, and nothing else is', () => {
    const rows = buildActivityRows({
      scheduleRuns: [
        { ...scheduleRuns[0], id: 'running', status: 'started' },
        { ...scheduleRuns[0], id: 'approval', status: 'requires_action' },
        { ...scheduleRuns[0], id: 'refused', status: 'refused' },
        { ...scheduleRuns[0], id: 'interrupted', status: 'interrupted' },
      ],
      schedulesById,
      eventEntries: [
        { ...eventEntries[0], id: 'queued', run: undefined },
        { ...eventEntries[0], id: 'pending', outcome: 'pending', run: undefined },
        { ...eventEntries[0], id: 'handled', outcome: 'duplicate', run: undefined },
      ],
      nameOf: () => undefined,
      localize,
    });
    const found = (result: Parameters<typeof filterActivityRows>[1]) =>
      filterActivityRows(rows, result, 'all')
        .map((row) => row.id.split(':')[1])
        .sort();
    expect(found('progress')).toEqual(['approval', 'pending', 'queued', 'running']);
    expect(found('failed')).toEqual(['interrupted', 'refused']);
    expect(found('skipped')).toEqual(['handled']);
  });
});

describe('a run a person stopped', () => {
  const run = {
    id: 'run-10',
    scheduleId: 'sched-1',
    scheduledFor: '2026-12-02T08:00:00Z',
    firedAt: '2026-12-02T08:00:00Z',
    status: 'interrupted',
  } as const;
  const event = { status: 'interrupted', reason: 'stopped' } as const;
  const rowsFor = (stopped?: true) =>
    buildActivityRows({
      scheduleRuns: [{ ...run, stopped }],
      schedulesById,
      eventEntries: [{ ...eventEntries[0], run: { ...event, stopped } }],
      nameOf: () => undefined,
      localize,
    });

  it('reads the same for a schedule and an event, and is no failure', () => {
    const rows = rowsFor(true);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        statusLabel: 'com_ui_automations_result_stopped',
        tone: 'neutral',
        bucket: 'stopped',
        extraNote: undefined,
      });
    }
  });

  it('is not claimed of one the server cut off', () => {
    for (const row of rowsFor()) {
      expect(row).toMatchObject({
        statusLabel: 'com_ui_events_activity_run_interrupted',
        tone: 'error',
        bucket: 'failed',
      });
    }
  });
});

describe('a run that waits or was passed over', () => {
  const due = '2026-12-02T08:00:00Z';
  const waiting = new Map([
    ['sched-1', { ...schedulesById.get('sched-1')!, nextRunAt: due, waiting: true as const }],
  ]);
  const build = (scheduleRuns: TScheduleRunEntry[] = [], event?: EventActivity['run']) =>
    buildActivityRows({
      scheduleRuns,
      schedulesById: waiting,
      eventEntries: event ? [{ ...eventEntries[0], run: event }] : [],
      nameOf: () => undefined,
      localize,
    });

  it('lists a due schedule as waiting until its run is on record', () => {
    expect(build()).toEqual([
      expect.objectContaining({
        statusLabel: 'com_ui_automations_result_waiting',
        automationKey: 'schedule:sched-1',
        tone: 'neutral',
        bucket: 'progress',
        at: due,
      }),
    ]);
    const started = build([
      { id: 'run-11', scheduleId: 'sched-1', scheduledFor: due, firedAt: due, status: 'started' },
    ]);
    expect(started.map((row) => row.id)).toEqual(['schedule:run-11']);
  });

  it('shows an event from before an edit as skipped, with why', () => {
    const rows = build([], { status: 'refused', reason: 'changed' });
    expect(rows.find((row) => row.kind === 'event')).toMatchObject({
      statusLabel: 'com_ui_automations_result_skipped',
      extraNote: 'com_ui_events_reason_edited',
      bucket: 'skipped',
    });
  });
});
