import type { ScheduleEngineDeps, ScheduleLimits, ScheduleUserContext } from './types';
import type { FireableSchedule } from './types';
import { startScheduleEngine } from './engine';
import { onceAt } from './cadence';

const LEASE_MS = 5 * 60_000;
const OWNER: ScheduleUserContext = { id: 'user-1', tenantId: 't1', role: 'USER' };
const LIMITS: ScheduleLimits = {
  enabled: true,
  maxPerUser: 10,
  minIntervalMinutes: 60,
  autoDisableAfterFailures: 5,
  admissionConcurrency: 20,
  fireConcurrency: 5,
  startWithinMinutes: 60,
  mcpPreflightConcurrency: 3,
  mcpPreflightTimeoutMs: 300_000,
  requireProject: false,
  once: { lateMinutes: 1440, keepDays: 30 },
};

/**
 * A schedule due 60s ago whose lease was just taken, so the tick reads it as due
 * rather than misfired (`dbNow` is derived from `leaseUntil - LEASE_MS`).
 */
function makeClaimedSchedule(overrides: Partial<FireableSchedule> = {}): FireableSchedule {
  const now = Date.now();
  return {
    id: 'sched-1',
    user: 'user-1' as never,
    tenantId: 't1',
    name: 'Digest',
    prompt: 'Summarize',
    agent_id: 'agent-1',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    claimToken: 'ct-1',
    leaseBy: 'inst-1',
    nextRunAt: new Date(now - 60_000),
    leaseUntil: new Date(now + LEASE_MS),
    runCount: 0,
    failureCount: 0,
    balanceSkipCount: 0,
    ...overrides,
  } as FireableSchedule;
}

function makeMethods(...schedules: FireableSchedule[]) {
  const waiting = [...schedules];
  const due = (schedule: FireableSchedule) => schedule.nextRunAt ?? new Date();
  return {
    // Each occurrence can be claimed once: a late one by the pass that gives those up, unless
    // it is of a one-time schedule, which stays in line.
    claimDueSchedule: jest.fn(
      async ({
        user,
        before,
      }: {
        user?: unknown;
        before?: Date;
      }): Promise<FireableSchedule | null> => {
        const found = waiting.findIndex(
          (schedule) =>
            (user == null || String(schedule.user) === String(user)) &&
            (before == null || (due(schedule) < before && onceAt(schedule.cadence) == null)),
        );
        return found < 0 ? null : waiting.splice(found, 1)[0];
      },
    ),
    getDueSchedules: jest.fn(async (notBefore: Date) =>
      waiting
        .filter((schedule) => due(schedule) >= notBefore || onceAt(schedule.cadence) != null)
        .map(({ user, nextRunAt }) => ({ user, nextRunAt })),
    ),
    getCapacityOccupancy: jest.fn(async () => ({ takenSlots: [], unslotted: 0, owners: [] })),
    recordPassedOver: jest.fn(async () => undefined),
    countActiveRuns: jest.fn(async () => 0),
    advanceSchedule: jest.fn(
      async (_id: string, _next: Date | null, _from?: Date, _token?: string, _missed?: unknown) =>
        true,
    ),
    markCapacityFull: jest.fn(async () => undefined),
    recordPendingMissed: jest.fn(async () => undefined),
    getSchedulesWithPendingMissed: jest.fn(async (): Promise<string[]> => []),
    releaseLeaseByHolder: jest.fn(async () => undefined),
    disableSchedule: jest.fn(async (_id: string, _reason: string, _token?: string) => undefined),
    releaseLease: jest.fn(async () => true),
    deleteScheduleRun: jest.fn(async () => undefined),
    getRunsForReconciliation: jest.fn(async () => []),
    cancelFixedScheduleRun: jest.fn(async () => false),
    markRunsReconciled: jest.fn(async () => undefined),
    getUnbookkeptRuns: jest.fn(async () => []),
    getDeletingSchedules: jest.fn(async () => []),
    markEraseAttempted: jest.fn(async () => undefined),
    recordRunOutcome: jest.fn(async () => undefined),
    returnRun: jest.fn(async () => undefined),
    getUnarmedSchedules: jest.fn(async () => []),
    armSchedule: jest.fn(async () => undefined),
    eraseScheduleIfDrained: jest.fn(async () => true),
    finalizeBookkeeping: jest.fn(async () => undefined),
    finishSchedule: jest.fn(async (_id: string, _reason?: 'missed') => true),
    getEndedSchedules: jest.fn(async (): Promise<FireableSchedule[]> => []),
    getFinishedSchedules: jest.fn(async (): Promise<Array<{ id: string; user: string }>> => []),
    getActiveRunsForSchedule: jest.fn(async (): Promise<unknown[]> => []),
    markScheduleDeleting: jest.fn(async (_id: string, _user: string, _finishedBy?: Date) => null),
  };
}

function makeDeps(
  methods: ReturnType<typeof makeMethods>,
  over: Partial<ScheduleEngineDeps> = {},
): ScheduleEngineDeps {
  return {
    methods: methods as unknown as ScheduleEngineDeps['methods'],
    getLimits: async () => LIMITS,
    getUserContext: async () => OWNER,
    isOutOfBalance: async () => false,
    preflightMCP: jest.fn().mockResolvedValue([]),
    agentAccess: async () => 'ok',
    hasScheduleAccess: async () => true,
    resolveFiles: async () => [],
    enqueueTrigger: jest.fn(async () => undefined),
    getTriggerDelivery: async () => null,
    runInTenantContext: (_user, fn) => fn(),
    getJobStatus: async () => null,
    abortScheduledJob: async () => true,
    clearReconciledJob: async () => undefined,
    isOwnerDeleting: async () => false,
    isTermsBlocked: async () => false,
    isGloballyDisabled: async () => false,
    countActiveRunsGlobal: async () => 0,
    withGlobalCapacitySlot: (_cap: number, claim: (slot: number) => Promise<unknown>) => claim(0),
    ...over,
  } as ScheduleEngineDeps;
}

/** Builds the engine, awaits one pass and parks its timer. A stopped engine starts nothing. */
async function tickOnce(deps: ScheduleEngineDeps): Promise<void> {
  const engine = startScheduleEngine(deps);
  try {
    await engine.runTick();
  } finally {
    engine.stop();
  }
}

/** Drives one AWAITED reconciliation pass (startup's own is fire-and-forget). */
async function reconcileOnce(deps: ScheduleEngineDeps): Promise<void> {
  const engine = startScheduleEngine(deps);
  engine.stop();
  await engine.reconcile();
}

afterEach(() => jest.restoreAllMocks());

/** Overdue past the 60 minutes it may wait, so the tick gives it up instead of firing. */
const staleAt = () => new Date(Date.now() - 65 * 60_000);

describe('armed-engine retained-job recovery', () => {
  it('uses the host erasure acknowledgement barrier instead of raw storage erasure', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    methods.getDeletingSchedules.mockResolvedValue([{ id: 'deleting' }] as never);
    const eraseSettledSchedule = jest.fn(async () => false);
    await reconcileOnce(makeDeps(methods, { eraseSettledSchedule }));
    expect(eraseSettledSchedule).toHaveBeenCalledWith('deleting');
    expect(methods.eraseScheduleIfDrained).not.toHaveBeenCalled();
  });

  it('retries held-job settlement independently of active and unbookkept Mongo rows', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    const reconcileRetainedJobs = jest.fn(async () => undefined);
    await reconcileOnce(makeDeps(methods, { reconcileRetainedJobs }));
    expect(reconcileRetainedJobs).toHaveBeenCalled();
  });
});

describe('runTick misfire skip-forward', () => {
  it('advances a stale occurrence to the next one that may still start', async () => {
    const latestStart = Date.now() - LIMITS.startWithinMinutes * 60_000;
    const schedule = makeClaimedSchedule({ nextRunAt: staleAt() });
    const methods = makeMethods(schedule);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;
    await tickOnce(makeDeps(methods));
    // Skipping forward is the whole point of the branch. Leaving nextRunAt on the
    // stale occurrence would make every later tick reclaim and skip the same one,
    // so a schedule overdue past an outage would never fire again.
    expect(methods.advanceSchedule).toHaveBeenCalledTimes(1);
    const [id, next, expectedFrom, token] = methods.advanceSchedule.mock.calls[0];
    expect(id).toBe('sched-1');
    expect(next).toBeInstanceOf(Date);
    expect(next?.getTime()).toBeGreaterThan(latestStart);
    // Fenced on the claimed occurrence and the claim token, so a re-claim or an
    // owner edit is not clobbered.
    expect(expectedFrom).toBe(schedule.nextRunAt);
    expect(token).toBe('ct-1');
    // Being overdue is not a fault: the schedule stays enabled and is not fired.
    expect(methods.disableSchedule).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gives up a late occurrence as missed, in the write that moves the schedule on', async () => {
    const schedule = makeClaimedSchedule({ nextRunAt: staleAt(), configRevision: 3 });
    const methods = makeMethods(schedule);
    await tickOnce(makeDeps(methods));

    expect(methods.advanceSchedule.mock.calls[0][4]).toEqual({
      scheduledFor: schedule.nextRunAt,
      reason: 'not_started',
      revision: 3,
    });
    expect(methods.recordPendingMissed).toHaveBeenCalledWith('sched-1');
  });

  it.each([
    ['seen full since it fell due', 30_000, 'no_capacity'],
    ['last seen full before a long silence', 12 * 60_000, 'not_started'],
    ['seen full only before it fell due', 25 * 60_000, 'not_started'],
  ])('says why when the deployment was %s', async (_case, ago, reason) => {
    const methods = makeMethods(
      makeClaimedSchedule({ nextRunAt: staleAt(), capacityFullAt: new Date(Date.now() - ago) }),
    );
    await tickOnce(makeDeps(methods));

    expect(methods.advanceSchedule.mock.calls[0][4]).toEqual(expect.objectContaining({ reason }));
  });

  it('records nothing for an occurrence another claim has already moved', async () => {
    const methods = makeMethods(makeClaimedSchedule({ nextRunAt: staleAt() }));
    methods.advanceSchedule.mockResolvedValueOnce(false);
    await tickOnce(makeDeps(methods));

    expect(methods.recordPendingMissed).not.toHaveBeenCalled();
  });

  it('still moves the schedule on when the missed run cannot be written yet', async () => {
    const methods = makeMethods(makeClaimedSchedule({ nextRunAt: staleAt() }));
    methods.recordPendingMissed.mockRejectedValue(new Error('mongo unavailable') as never);
    await tickOnce(makeDeps(methods));

    expect(methods.advanceSchedule).toHaveBeenCalledTimes(1);
  });

  it('gives up late occurrences side by side, so one slow write does not hold back the rest', async () => {
    const methods = makeMethods(
      ...[1, 2, 3].map((n) => makeClaimedSchedule({ id: `sched_${n}`, nextRunAt: staleAt() })),
    );
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const moved: string[] = [];
    methods.advanceSchedule.mockImplementation(async (id) => {
      if (id === 'sched_1') await slow;
      else if (moved.push(id) === 2) release();
      return true;
    });

    const pass = tickOnce(makeDeps(methods));
    const stuck = new Promise((resolve) => setTimeout(resolve, 1000, 'stuck').unref());
    const outcome = await Promise.race([pass, stuck]);
    release();
    await pass;

    expect(outcome).not.toBe('stuck');
    expect(moved).toEqual(['sched_2', 'sched_3']);
  });

  it('writes the missed runs left over from an earlier pass', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    methods.getSchedulesWithPendingMissed.mockResolvedValue(['sched-9']);
    await reconcileOnce(makeDeps(methods));

    expect(methods.recordPendingMissed).toHaveBeenCalledWith('sched-9');
  });

  it('releases its old holder when an owner edit fences the misfire advance', async () => {
    const schedule = makeClaimedSchedule({ nextRunAt: staleAt() });
    const methods = makeMethods(schedule);
    // The edit rotated claimToken/nextRunAt after this worker claimed but preserved
    // its unique lease holder, so the token-fenced advance no longer matches.
    methods.advanceSchedule.mockResolvedValueOnce(false);

    await tickOnce(makeDeps(methods));

    expect(methods.releaseLeaseByHolder).toHaveBeenCalledWith('sched-1', 'inst-1');
  });

  it('disables and clears a stale occurrence whose cadence is uncomputable', async () => {
    const schedule = makeClaimedSchedule({ nextRunAt: staleAt(), timezone: 'Not/AZone' });
    const methods = makeMethods(schedule);
    await tickOnce(makeDeps(methods));
    expect(methods.disableSchedule).toHaveBeenCalledWith('sched-1', 'invalid_schedule', 'ct-1');
    expect(methods.advanceSchedule).toHaveBeenCalledWith(
      'sched-1',
      null,
      schedule.nextRunAt,
      'ct-1',
      expect.objectContaining({ scheduledFor: schedule.nextRunAt }),
    );
  });

  it('leaves a stale occurrence alone when its disable failed', async () => {
    const schedule = makeClaimedSchedule({ nextRunAt: staleAt(), timezone: 'Not/AZone' });
    const methods = makeMethods(schedule);
    methods.disableSchedule.mockRejectedValue(new Error('mongo unavailable') as never);
    await tickOnce(makeDeps(methods));
    // Clearing nextRunAt without the disable landing would leave `enabled: true`
    // with no nextRunAt and no disabledReason: unclaimable and invisible.
    expect(methods.advanceSchedule).not.toHaveBeenCalled();
  });
});

describe('runTick error handling', () => {
  it('uses readiness admission capacity independently of generation capacity', async () => {
    const schedules = Array.from({ length: 6 }, (_, index) =>
      makeClaimedSchedule({
        id: `sched-${index}`,
        user: `user-${index}` as never,
        claimToken: `ct-${index}`,
        leaseBy: `inst-${index}`,
      }),
    );
    const methods = makeMethods(...schedules);
    methods.countActiveRuns.mockResolvedValue(5);
    const getUserContext = jest.fn(async () => null);

    await tickOnce(
      makeDeps(methods, {
        getLimits: async () => ({ ...LIMITS, admissionConcurrency: 6, fireConcurrency: 1 }),
        getUserContext,
      }),
    );

    expect(getUserContext).toHaveBeenCalledTimes(6);
    expect(methods.countActiveRuns).not.toHaveBeenCalled();
  });

  it('starts later admissions while an earlier schedule is still in preflight', async () => {
    const first = makeClaimedSchedule();
    const second = makeClaimedSchedule({
      id: 'sched-2',
      user: 'user-2' as never,
      claimToken: 'ct-2',
      leaseBy: 'inst-2',
    });
    const methods = makeMethods(first, second);
    let releaseFirst!: () => void;
    const firstPreflight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markSecondStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const getUserContext = jest.fn(
      async (userId: Parameters<ScheduleEngineDeps['getUserContext']>[0]) => {
        if (String(userId) === 'user-1') {
          await firstPreflight;
        } else {
          markSecondStarted();
        }
        return null;
      },
    );
    const engine = startScheduleEngine(makeDeps(methods, { getUserContext }));

    const tick = engine.runTick();
    await secondStarted;
    expect(getUserContext).toHaveBeenCalledWith('user-2');
    releaseFirst();
    await expect(tick).resolves.toBe(0);
    engine.stop();
  });

  it('ends a pass while a slow admission goes on, so a freed place is not held up', async () => {
    let release!: () => void;
    const slow = new Promise<null>((resolve) => {
      release = () => resolve(null);
    });
    const deps = makeDeps(makeMethods(makeClaimedSchedule()), { getUserContext: () => slow });
    const engine = startScheduleEngine(deps);
    await expect(engine.runTick()).resolves.toBe(0);
    release();
    engine.stop();
  });

  it('ends the pass a caller asked for, also when every pass is asked to be followed by another', async () => {
    const deps = makeDeps(makeMethods());
    let passes = 0;
    const engine = startScheduleEngine({
      ...deps,
      getLimits: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        passes += 1;
        engine.wake();
        return LIMITS;
      },
    });
    const stuck = new Promise((resolve) => setTimeout(resolve, 1000, 'stuck').unref());
    const outcome = await Promise.race([engine.runTick(), stuck]);
    while (passes < 3) await new Promise((resolve) => setImmediate(resolve));
    engine.stop();
    expect(outcome).toBe(0);
  });

  it('does not start a pass when woken after stop', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    const engine = startScheduleEngine(makeDeps(methods));
    engine.stop();
    engine.wake();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(methods.claimDueSchedule).not.toHaveBeenCalled();
  });

  it('retains the due occurrence when a preflight query throws', async () => {
    const schedule = makeClaimedSchedule();
    const methods = makeMethods(schedule);
    await tickOnce(
      makeDeps(methods, {
        // A transient infrastructure failure on one of the preflight reads.
        getUserContext: async () => {
          throw new Error('mongo unavailable');
        },
      }),
    );
    // Advancing schedules the NEXT recurrence, so the due one would be discarded
    // permanently with no ScheduleRun row and no evidence it was ever attempted.
    // The lease is left to expire instead, which re-claims THIS occurrence.
    expect(methods.advanceSchedule).not.toHaveBeenCalled();
    // A transient read failure says nothing about the schedule's validity.
    expect(methods.disableSchedule).not.toHaveBeenCalled();
  });

  it('disables and clears an uncomputable cadence whose in-fire disable threw', async () => {
    // An unparseable timezone makes the next run uncomputable, so fireSchedule
    // disables the schedule up front — and throws out to the tick when that write
    // fails. Retrying is pointless here: the occurrence can never be computed, and
    // leaving the lease would re-claim it forever.
    const schedule = makeClaimedSchedule({ timezone: 'Not/AZone' });
    const methods = makeMethods(schedule);
    methods.disableSchedule
      .mockRejectedValueOnce(new Error('mongo unavailable') as never)
      .mockResolvedValueOnce(undefined as never);
    await tickOnce(makeDeps(methods));
    expect(methods.disableSchedule).toHaveBeenCalledTimes(2);
    // null clears nextRunAt, so the disabled schedule is no longer due.
    expect(methods.advanceSchedule).toHaveBeenCalledWith(
      'sched-1',
      null,
      schedule.nextRunAt,
      'ct-1',
      undefined,
    );
  });

  it('does not clear nextRunAt when the disable itself keeps failing', async () => {
    const schedule = makeClaimedSchedule({ timezone: 'Not/AZone' });
    const methods = makeMethods(schedule);
    methods.disableSchedule.mockRejectedValue(new Error('mongo unavailable') as never);
    await tickOnce(makeDeps(methods));
    // Advancing on a failed disable would leave `enabled: true` with no nextRunAt
    // and no disabledReason: permanently unclaimable and invisible to its owner.
    expect(methods.advanceSchedule).not.toHaveBeenCalled();
  });
});

describe('reconciliation consults the durable trigger delivery', () => {
  const YOUNG = () => new Date(Date.now() - 5 * 60_000); // past reconcile min, before orphan cutoff
  const OLD = () => new Date(Date.now() - 60 * 60_000); // past the 30-minute orphan cutoff

  function joblessRun(firedAt: Date, deliveryKey: string | undefined = 'dk1') {
    return {
      scheduleId: 's1',
      scheduledFor: new Date('2026-01-01T00:00:00.000Z'),
      user: 'u1',
      status: 'started',
      conversationId: 'conv-1',
      firedAt,
      ...(deliveryKey != null ? { deliveryKey } : {}),
    };
  }

  async function runReconcile(
    run: ReturnType<typeof joblessRun>,
    getTriggerDelivery: ScheduleEngineDeps['getTriggerDelivery'],
  ) {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([run]);
    await tickOnce(makeDeps(methods, { getJobStatus: async () => null, getTriggerDelivery }));
    return methods;
  }

  it('settles a DEAD delivery as error promptly, before the 30-minute orphan age', async () => {
    const methods = await runReconcile(joblessRun(YOUNG()), async () => ({
      status: 'dead',
      // The durable record's lastError is an AgentTriggerDeliveryFailure OBJECT, not a
      // string — the recorded outcome must carry its `message`, or the String-typed
      // Mongoose field rejects the cast and the run keeps its capacity slot.
      lastError: {
        code: 'rate_limited',
        message: 'rate limited',
        certainty: 'definite' as const,
        retryable: false,
        attemptedAt: new Date(),
      },
    }));
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 's1', status: 'error', error: 'rate limited' }),
    );
  });

  it.each([
    [
      'missed when no process took it in time',
      { code: 'START_EXPIRED', status: 503 },
      { status: 'missed', error: 'not_started', clearConversationId: true },
    ],
    [
      'refused when its agent is gone or closed to its owner',
      { code: 'FIRE_REJECTED', status: 403 },
      { status: 'error', error: 'no_access', clearConversationId: true },
    ],
  ])('settles an undelivered run as %s', async (_name, failure, outcome) => {
    const methods = await runReconcile(joblessRun(YOUNG()), async () => ({
      status: 'dead',
      lastError: {
        message: 'internal text',
        certainty: 'definite' as const,
        retryable: false,
        attemptedAt: new Date(),
        ...failure,
      },
    }));
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(expect.objectContaining(outcome));
  });

  it('replays admission-only MCP evidence without consulting a generation job', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([
      {
        ...joblessRun(YOUNG()),
        admissionOnly: true,
        error: 'mcp_configuration_missing',
        mcp: [
          {
            server: 'Notion',
            agentId: 'research-agent',
            status: 'mcp_configuration_missing',
          },
        ],
      },
    ]);
    const getJobStatus = jest.fn(async () => {
      throw new Error('admission-only rows have no job');
    });

    await tickOnce(makeDeps(methods, { getJobStatus }));

    expect(getJobStatus).not.toHaveBeenCalled();
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: 's1',
        status: 'error',
        error: 'mcp_configuration_missing',
        clearConversationId: true,
        mcp: [
          {
            server: 'Notion',
            agentId: 'research-agent',
            status: 'mcp_configuration_missing',
          },
        ],
      }),
    );
  });

  it('does NOT orphan a PENDING delivery past the cutoff (Retry-After may still fire it)', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => ({ status: 'pending' }));
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('does NOT orphan a LEASED delivery past the cutoff', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => ({ status: 'leased' }));
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('does NOT orphan a STAGING delivery past the cutoff', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => ({ status: 'staging' }));
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('does NOT orphan a BATCHED delivery past the cutoff', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => ({ status: 'batched' }));
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('falls back to the legacy interrupted orphan for a SUCCEEDED delivery past the cutoff', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => ({ status: 'succeeded' }));
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 's1', status: 'interrupted' }),
    );
  });

  it('does not prematurely orphan a SUCCEEDED delivery before the cutoff', async () => {
    const methods = await runReconcile(joblessRun(YOUNG()), async () => ({ status: 'succeeded' }));
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('uses the legacy orphan policy when the delivery record is gone (null)', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => null);
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted' }),
    );
  });

  it('DEFERS (stays reconcilable) when the delivery lookup fails', async () => {
    const methods = await runReconcile(joblessRun(OLD()), async () => {
      throw new Error('delivery store unavailable');
    });
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });
});

describe('reconciliation is isolated per row', () => {
  /**
   * A row that always throws must not abort the pass. The store stamps every examined
   * row afterward so persistent failures rotate behind rows the bounded window has not
   * inspected yet.
   */
  it('keeps reconciling after a row throws', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    const rows = [
      { scheduleId: 'poison', scheduledFor: new Date(0), user: 'u1', status: 'started' },
      { scheduleId: 'healthy', scheduledFor: new Date(0), user: 'u1', status: 'started' },
    ];
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue(rows);
    (methods.recordRunOutcome as jest.Mock).mockImplementation(async (params) => {
      if (params.scheduleId === 'poison') {
        throw new Error('permanently broken row');
      }
    });

    await tickOnce(
      makeDeps(methods, {
        // Both rows are orphans well past the cutoff, so both reach recordRunOutcome.
        getJobStatus: async () => null,
      }),
    );

    const settled = (methods.recordRunOutcome as jest.Mock).mock.calls.map(
      ([params]) => params.scheduleId,
    );
    expect(settled).toContain('poison');
    expect(settled).toContain('healthy');
  });
});

describe('unarmed recovery sweep', () => {
  it('disables an unarmed schedule whose cadence is uncomputable', async () => {
    const methods = makeMethods();
    const broken = makeClaimedSchedule({
      id: 'sched-broken',
      timezone: 'Not/AZone',
      claimToken: 'ct-9',
      configRevision: 4,
      nextRunAt: undefined,
    });
    const healthy = makeClaimedSchedule({
      id: 'sched-ok',
      claimToken: 'ct-10',
      nextRunAt: undefined,
    });
    (methods.getUnarmedSchedules as jest.Mock).mockResolvedValue([broken, healthy]);

    await reconcileOnce(makeDeps(methods));

    // Skipping the broken row left it enabled-but-unarmed forever: holding the
    // owner's slot, never firing, and re-filling the bounded window ahead of
    // valid crash-left rows. Fenced on token + revision so a concurrent edit
    // that repairs the cadence wins over this observation of the broken one.
    expect(methods.disableSchedule).toHaveBeenCalledWith(
      'sched-broken',
      'invalid_schedule',
      'ct-9',
      4,
    );
    expect(methods.armSchedule).toHaveBeenCalledWith('sched-ok', expect.any(Date));
  });
});

describe('bookkeeping replay rotation', () => {
  it('stamps every replayed row so persistent failures rotate out of the window', async () => {
    const methods = makeMethods();
    const poison = {
      _id: 'row-1',
      scheduleId: 'poison',
      scheduledFor: new Date(0),
      user: 'u1',
      status: 'success',
    };
    (methods.getUnbookkeptRuns as jest.Mock).mockResolvedValue([poison]);
    (methods.finalizeBookkeeping as jest.Mock).mockRejectedValue(new Error('permanently broken'));

    await reconcileOnce(makeDeps(methods));

    // getUnbookkeptRuns reads least-recently-attempted first; without the stamp a
    // batch of failing rows re-fills the bounded window and every later terminal
    // row's counters never land.
    expect(methods.markRunsReconciled).toHaveBeenCalledWith([poison]);
  });

  /**
   * A terminal run reaches this pass only because its OWNER crashed before bookkeeping —
   * which is also before it could release the job it retained for exactly this recovery.
   * A preserved job is kept WITHOUT `completedAt` so the store's finished-job sweep cannot
   * reap it early, so if this pass does not clear it, nothing ever does.
   */
  it('releases the retained job once replayed bookkeeping is durable', async () => {
    const methods = makeMethods();
    const unbookkept = {
      _id: 'row-2',
      scheduleId: 'sched-crashed',
      scheduledFor: new Date(0),
      user: 'u1',
      status: 'success',
      conversationId: 'convo-crashed',
      mcp: [{ server: 'Notion', agentId: 'research-agent', status: 'ready' }],
    };
    (methods.getUnbookkeptRuns as jest.Mock).mockResolvedValue([unbookkept]);
    const clearReconciledJob = jest.fn(async () => undefined);

    await reconcileOnce(makeDeps(methods, { clearReconciledJob }));

    expect(methods.finalizeBookkeeping).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: 'sched-crashed',
        mcp: [{ server: 'Notion', agentId: 'research-agent', status: 'ready' }],
      }),
    );
    expect(clearReconciledJob).toHaveBeenCalledWith('convo-crashed', {
      scheduleId: 'sched-crashed',
      scheduledFor: new Date(0),
    });
  });

  /** The retained job is the only surviving evidence when bookkeeping fails, so it must
   *  outlive a failed replay rather than be cleared alongside it. */
  it('keeps the retained job when the bookkeeping replay itself fails', async () => {
    const methods = makeMethods();
    (methods.getUnbookkeptRuns as jest.Mock).mockResolvedValue([
      {
        _id: 'row-3',
        scheduleId: 'sched-broken-bk',
        scheduledFor: new Date(0),
        user: 'u1',
        status: 'success',
        conversationId: 'convo-broken',
      },
    ]);
    (methods.finalizeBookkeeping as jest.Mock).mockRejectedValue(new Error('mongo down'));
    const clearReconciledJob = jest.fn(async () => undefined);

    await reconcileOnce(makeDeps(methods, { clearReconciledJob }));

    expect(clearReconciledJob).not.toHaveBeenCalled();
  });
});

describe('reconciliation abort fence', () => {
  const scheduledFor = new Date(0);
  const abortedRun = (abortAgeMs: number, status = 'started', jobGone = false) => ({
    scheduleId: 'sched-1',
    scheduledFor,
    user: 'u1',
    status,
    conversationId: jobGone ? 'c1' : 'c1',
    firedAt: new Date(Date.now() - 60 * 60_000),
    abortRequestedAt: new Date(Date.now() - abortAgeMs),
  });
  const abortedJob = async () => ({
    status: 'aborted',
    scheduleId: 'sched-1',
    scheduledFor: scheduledFor.toISOString(),
  });

  /**
   * A job reads `aborted` the moment abortJob wins its status CAS — BEFORE the
   * generation owner has unwound and persisted (partial response, user message).
   * Settling here releases the run mid-persistence: an account-deletion drain then
   * observes zero active runs and destroys data a pending save recreates. The owner's
   * own outcome write is the only settlement while its abort is in flight.
   */
  it('defers an aborted job while its abort is in flight', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([abortedRun(60_000)]);
    const clearReconciledJob = jest.fn(async () => undefined);
    await tickOnce(makeDeps(methods, { getJobStatus: abortedJob, clearReconciledJob }));

    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
    expect(clearReconciledJob).not.toHaveBeenCalled();
  });

  it('finalizes an aborted job once its owner is presumed dead', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([abortedRun(31 * 60_000)]);
    const clearReconciledJob = jest.fn(async () => undefined);
    await tickOnce(makeDeps(methods, { getJobStatus: abortedJob, clearReconciledJob }));

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 'sched-1', status: 'interrupted' }),
    );
    expect(clearReconciledJob).toHaveBeenCalled();
  });

  it('omits the conversation link when the aborted job never started', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([abortedRun(31 * 60_000)]);
    const preStartAbortedJob = async () => ({
      status: 'aborted',
      scheduleId: 'sched-1',
      scheduledFor: scheduledFor.toISOString(),
      createdEventEmitted: false,
    });
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: preStartAbortedJob,
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    // A pre-start abort reserved an id but no conversation ever came to exist;
    // projecting it hands the card a link to a missing chat, and the row's
    // reserved id is erased so the crash-retry replay cannot restore it either.
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'interrupted',
        conversationId: undefined,
        clearConversationId: true,
      }),
    );
  });

  /** Account-deletion quiesce DELETES the aborted job, so post-abort absence carries
   *  the same fence: the orphan branch must not settle a run whose owner is still
   *  unwinding its persistence. */
  it('defers a vanished job while its abort is in flight', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([abortedRun(60_000)]);
    await tickOnce(makeDeps(methods, { getJobStatus: async () => null }));

    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('still reaps a vanished job once the abort fence lapses', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([abortedRun(31 * 60_000)]);
    await tickOnce(makeDeps(methods, { getJobStatus: async () => null }));

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted' }),
    );
  });
});

describe('reconciliation resume hand-off fence', () => {
  const scheduledFor = new Date(0);
  const resumedRun = (claimAgeMs: number) => ({
    scheduleId: 'sched-1',
    scheduledFor,
    user: 'u1',
    status: 'started',
    conversationId: 'c1',
    firedAt: new Date(Date.now() - 60 * 60_000),
    resumeClaimedAt: new Date(Date.now() - claimAgeMs),
  });
  const pausedJob = async () => ({
    status: 'requires_action',
    scheduleId: 'sched-1',
    scheduledFor: scheduledFor.toISOString(),
  });

  it('does not release freshly reacquired capacity while approval claiming is in flight', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([resumedRun(60_000)]);

    await reconcileOnce(makeDeps(methods, { getJobStatus: pausedJob }));

    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('does not treat a temporarily missing hand-off job as an orphan', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([resumedRun(60_000)]);

    await reconcileOnce(makeDeps(methods, { getJobStatus: async () => null }));

    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
  });

  it('re-pauses a crashed resume after the hand-off fence expires', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([resumedRun(11 * 60_000)]);

    await reconcileOnce(makeDeps(methods, { getJobStatus: pausedJob }));

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 'sched-1', status: 'requires_action' }),
    );
  });
});

describe('reconciliation preserves the intended outcome', () => {
  const scheduledFor = new Date(0);
  /** A run whose inline outcome write never landed: old enough to reconcile, still
   *  `started`, with the owner's retained terminal job as the only evidence. */
  const unsettledRun = () => ({
    scheduleId: 'sched-1',
    scheduledFor,
    user: 'u1',
    status: 'started',
    conversationId: 'c1',
    firedAt: new Date(Date.now() - 60 * 60_000),
  });
  it.each([false, true])(
    'requires fixed cancellation proof (%s) before jobless settlement',
    async (proof) => {
      const methods = makeMethods(makeClaimedSchedule());
      methods.cancelFixedScheduleRun.mockResolvedValue(proof);
      const run = {
        ...unsettledRun(),
        fixedScheduleTarget: 'c1',
        deliveryKey: 'delivery',
        tenantId: 't1',
      };
      (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([run]);
      await tickOnce(makeDeps(methods));
      expect(methods.cancelFixedScheduleRun).toHaveBeenCalledWith({
        scheduleId: run.scheduleId,
        scheduledFor: run.scheduledFor,
        userId: run.user,
        tenantId: run.tenantId,
        conversationId: run.fixedScheduleTarget,
        deliveryKey: run.deliveryKey,
      });
      expect(methods.recordRunOutcome).toHaveBeenCalledTimes(Number(proof));
    },
  );

  const retainedComplete =
    (extra: Partial<import('./types').JobState> = {}) =>
    async () => ({
      status: 'complete',
      scheduleId: 'sched-1',
      scheduledFor: scheduledFor.toISOString(),
      ...extra,
    });

  it('does not finalize a run from a later occurrence at the same stream', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: async () => ({
          status: 'complete',
          scheduleId: 'sched-1',
          scheduledFor: new Date(scheduledFor.getTime() + 60 * 60_000).toISOString(),
        }),
      }),
    );
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted' }),
    );
  });

  /**
   * A terminal `complete` is generic: it covers a clean finish, a mid-run balance
   * refusal, and a provider failure the client swallowed into an error part. Deriving
   * `success` from it turned a transient outcome-write failure into a reset of the very
   * streaks that drive insufficient_balance and too_many_failures auto-disable.
   */
  it('does not copy denial evidence from a replacement occurrence at the same stream', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    const failure = {
      server: '',
      reason: 'tool_policy_denied' as const,
      status: 'mcp_permission_denied' as const,
      automaticReplay: false as const,
    };
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: async () => ({
          status: 'complete',
          scheduleId: 'other',
          scheduledFor: scheduledFor.toISOString(),
          scheduleMCPFailure: failure,
        }),
      }),
    );
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted' }),
    );
    expect(methods.recordRunOutcome).not.toHaveBeenCalledWith(
      expect.objectContaining({ mcp: expect.anything() }),
    );
  });

  it('passes job-retained MCP denial evidence to crash-recovery settlement', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    const failure = {
      server: '',
      agentId: 'child',
      reason: 'tool_policy_denied' as const,
      status: 'mcp_permission_denied' as const,
      recovery: 'configure' as const,
      automaticReplay: false as const,
    };
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: async () => ({
          status: 'complete',
          scheduleId: 'sched-1',
          scheduledFor: scheduledFor.toISOString(),
          scheduleMCPFailure: failure,
        }),
        clearReconciledJob: async () => undefined,
      }),
    );
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ mcp: [failure] }),
    );
  });

  it('waits for a confirmed stop when only the paused job carries a policy denial', async () => {
    const methods = makeMethods();
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    const failure = {
      server: '',
      agentId: 'child',
      reason: 'tool_policy_denied',
      status: 'mcp_permission_denied',
      recovery: 'configure',
      automaticReplay: false,
    } as const;
    let confirmed = false;
    const clearReconciledJob = jest.fn(async () => undefined);
    const deps = makeDeps(methods, {
      getJobStatus: retainedComplete({
        status: 'requires_action',
        createdAt: 123,
        scheduleMCPFailure: failure,
      }),
      abortScheduledJob: async (id, identity, options) =>
        confirmed && id === 'c1' && identity.createdAt === 123 && options?.preserve === true,
      clearReconciledJob,
    });

    await reconcileOnce(deps);
    expect(methods.recordRunOutcome).not.toHaveBeenCalled();
    expect(clearReconciledJob).not.toHaveBeenCalled();

    confirmed = true;
    await reconcileOnce(deps);
    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', mcp: [failure] }),
    );
    expect(clearReconciledJob).toHaveBeenCalled();
  });

  it('recovers a balance refusal as skipped_balance, not success', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    const clearReconciledJob = jest.fn(async () => undefined);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: retainedComplete({ scheduleOutcome: 'skipped_balance' }),
        clearReconciledJob,
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: 'sched-1', status: 'skipped_balance' }),
    );
    expect(clearReconciledJob).toHaveBeenCalled();
  });

  it('preserves an interrupted owner outcome instead of converting it to success', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: retainedComplete({
          scheduleOutcome: 'interrupted',
          scheduleOutcomeError: 'Stopped by owner',
        }),
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted', error: 'Stopped by owner' }),
    );
  });

  it('recovers a balance refusal that claimed an ERROR terminal as skipped_balance', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        // A mid-continuation balance refusal finalizes through completeJob('error'),
        // so the terminal is `error` — but the stamp still routes it to the
        // insufficient_balance streak instead of too_many_failures.
        getJobStatus: async () => ({
          status: 'error',
          scheduleId: 'sched-1',
          scheduledFor: scheduledFor.toISOString(),
          scheduleOutcome: 'skipped_balance',
        }),
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped_balance' }),
    );
  });

  it('recovers a swallowed generation failure as error, with the owner’s message', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: retainedComplete({
          scheduleOutcome: 'error',
          scheduleOutcomeError: 'upstream 503',
        }),
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', error: 'upstream 503' }),
    );
  });

  it('still records success when the owner left no stamp', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: retainedComplete(),
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
  });

  // The stamp crosses a serialization boundary, and recordRunOutcome would reject a
  // status outside its union: degrade to success rather than fail the recovery write.
  it.each(['requires_action', 'aborted', 'complete', 'error'] as const)(
    'retains job-only bearer denial through %s recovery before clearing evidence',
    async (status) => {
      const methods = makeMethods(makeClaimedSchedule());
      (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
      const denial = {
        server: 'Files',
        status: 'mcp_reauth_required',
        reason: 'consent_revoked',
        recovery: 'authorize',
        automaticReplay: false,
        detail: 'unattended_auth_required',
      };
      const clearReconciledJob = jest.fn(async () => undefined);
      await reconcileOnce(
        makeDeps(methods, {
          getJobStatus: retainedComplete({
            status,
            scheduleOutcomeError: `mcp_reauth_required: ${JSON.stringify([denial])}`,
          }),
          clearReconciledJob,
        }),
      );
      expect(methods.recordRunOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'error', mcp: [denial] }),
      );
      expect(clearReconciledJob).toHaveBeenCalled();
      expect(methods.recordRunOutcome.mock.invocationCallOrder[0]).toBeLessThan(
        clearReconciledJob.mock.invocationCallOrder[0],
      );
    },
  );

  it.each(['terminalPersistencePending', 'providerDrained'] as const)(
    'defers denial settlement while %s blocks pause cleanup',
    async (fence) => {
      const methods = makeMethods(makeClaimedSchedule());
      (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
      const clearReconciledJob = jest.fn(async () => undefined);
      await reconcileOnce(
        makeDeps(methods, {
          getJobStatus: retainedComplete({
            status: 'requires_action',
            [fence]: fence === 'terminalPersistencePending',
            scheduleOutcomeError:
              'mcp_reauth_required: [{"server":"Files","status":"mcp_reauth_required","detail":"unattended_auth_required","reason":"consent_revoked"}]',
          }),
          clearReconciledJob,
        }),
      );
      expect(methods.recordRunOutcome).not.toHaveBeenCalled();
      expect(clearReconciledJob).not.toHaveBeenCalled();
    },
  );

  it('degrades an unrecognized stamp to success', async () => {
    const methods = makeMethods(makeClaimedSchedule());
    (methods.getRunsForReconciliation as jest.Mock).mockResolvedValue([unsettledRun()]);
    await tickOnce(
      makeDeps(methods, {
        getJobStatus: retainedComplete({ scheduleOutcome: 'not_a_status' }),
        clearReconciledJob: jest.fn(async () => undefined),
      }),
    );

    expect(methods.recordRunOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
  });
});

describe('one-time schedules', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  /** A one-time schedule due at a moment, or so many minutes ago, as it is stored. */
  const once = (due: Date | number, over: Partial<FireableSchedule> = {}) => {
    const at = typeof due === 'number' ? minutesAgo(due) : due;
    return makeClaimedSchedule({
      cadence: { frequency: 'cron', expression: '0 8 1 1 *', at },
      nextRunAt: at,
      ...over,
    });
  };
  const lateBy = (lateMinutes: number) => ({
    getLimits: async () => ({ ...LIMITS, once: { ...LIMITS.once, lateMinutes } }),
  });

  it('still runs a one-time schedule that a stopped server slept through', async () => {
    const methods = makeMethods(once(5 * 60));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    // The run's own checks began, which a skipped occurrence never reaches.
    expect(agentAccess).toHaveBeenCalled();
    expect(methods.finishSchedule).not.toHaveBeenCalled();
    expect(methods.disableSchedule).not.toHaveBeenCalled();
  });

  it('counts it as missed once it is later than the operator allows', async () => {
    const methods = makeMethods(once(5 * 60));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { ...lateBy(60), agentAccess }));
    expect(agentAccess).not.toHaveBeenCalled();
    expect(methods.finishSchedule).toHaveBeenCalledWith('sched-1', 'missed', undefined);
    expect(methods.disableSchedule).not.toHaveBeenCalled();
    // Its history says so too, from the note that the same write left.
    const [, next, scheduledFor, , missed] = methods.advanceSchedule.mock.calls[0];
    expect(next).toBeNull();
    expect(missed).toMatchObject({ scheduledFor, reason: 'not_started' });
    expect(methods.recordPendingMissed).toHaveBeenCalledWith('sched-1');
  });

  it.each([
    ['stricter', 1440, 60, false],
    ['more generous', 60, 1440, true],
  ])("goes by the owner's %s limit, not the server's", async (_name, base, own, runs) => {
    const methods = makeMethods(once(5 * 60));
    const agentAccess = jest.fn(async () => 'ok' as const);
    const getLimits = jest.fn(async (user?: ScheduleUserContext) =>
      lateBy(user ? own : base).getLimits(),
    );
    let tenant: string | undefined;
    const runInTenantContext: ScheduleEngineDeps['runInTenantContext'] = (user, fn) => {
      tenant = user.tenantId;
      return fn();
    };
    await tickOnce(makeDeps(methods, { getLimits, runInTenantContext, agentAccess }));
    expect(getLimits).toHaveBeenCalledWith(OWNER);
    expect(tenant).toBe('t1');
    expect(agentAccess).toHaveBeenCalledTimes(runs ? 1 : 0);
    expect(methods.finishSchedule).toHaveBeenCalledTimes(runs ? 0 : 1);
  });

  it("reads no owner's limit for one on time, and runs it where none may be late", async () => {
    const methods = makeMethods(once(1));
    const getUserContext = jest.fn(async () => OWNER);
    const seen: number[] = [];
    const agentAccess = jest.fn(async () => {
      seen.push(getUserContext.mock.calls.length);
      return 'ok' as const;
    });
    await tickOnce(makeDeps(methods, { ...lateBy(0), getUserContext, agentAccess }));
    // Only the run itself looked its owner up.
    expect(seen).toEqual([1]);
    expect(methods.finishSchedule).not.toHaveBeenCalled();
  });

  it('keeps a late one due while the limit of its owner cannot be read', async () => {
    const methods = makeMethods(once(5 * 60));
    const getUserContext = jest.fn(async () => {
      throw new Error('mongo unavailable');
    });
    await tickOnce(makeDeps(methods, { getUserContext }));
    expect(methods.advanceSchedule).not.toHaveBeenCalled();
    expect(methods.finishSchedule).not.toHaveBeenCalled();
  });

  it('runs one that an older replica armed with its jitter', async () => {
    const methods = makeMethods(once(3, { nextRunAt: minutesAgo(1) }));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(agentAccess).toHaveBeenCalled();
    expect(methods.finishSchedule).not.toHaveBeenCalled();
  });

  it("does not run the next year's occurrence that an older replica armed", async () => {
    const at = minutesAgo(525_600);
    const lastRun = { scheduledFor: at, status: 'success' } as never;
    const methods = makeMethods(once(at, { nextRunAt: minutesAgo(1), lastRun }));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(agentAccess).not.toHaveBeenCalled();
    expect(methods.finishSchedule).toHaveBeenCalledWith('sched-1', undefined, undefined);
    expect(methods.recordPendingMissed).not.toHaveBeenCalled();
  });

  describe('in the sweep', () => {
    it('finishes one that ran and tells a missed one apart', async () => {
      const at = minutesAgo(5);
      const noted = { scheduledFor: at, status: 'missed' } as never;
      const ran = once(at, {
        id: 'ran',
        lastRun: { scheduledFor: at, status: 'success' } as never,
      });
      const missed = once(5, { id: 'missed' });
      const methods = makeMethods(makeClaimedSchedule());
      methods.getEndedSchedules.mockResolvedValue([
        ran,
        missed,
        once(at, { id: 'noted', lastRun: noted }),
      ]);
      await reconcileOnce(makeDeps(methods));
      // Startup makes a pass of its own, so each call may be there twice.
      const finished = methods.finishSchedule.mock.calls.map(
        ([id, reason]) => [id, reason] as const,
      );
      expect(new Map(finished)).toEqual(
        new Map([
          ['ran', undefined],
          ['missed', 'missed'],
          ['noted', 'missed'],
        ]),
      );
    });

    it('arms one whose creation stopped before it was armed', async () => {
      const at = new Date(Date.now() + 60 * 60_000);
      const ahead = once(0, {
        cadence: { frequency: 'cron', expression: '0 8 1 1 *', at },
        nextRunAt: undefined,
      });
      const methods = makeMethods(makeClaimedSchedule());
      methods.getEndedSchedules.mockResolvedValue([ahead]);
      await reconcileOnce(makeDeps(methods));
      expect(methods.armSchedule).toHaveBeenCalledWith('sched-1', at);
      expect(methods.finishSchedule).not.toHaveBeenCalled();
    });

    it('arms such a one after its moment too, unless something took it before', async () => {
      const unarmed = { nextRunAt: undefined };
      const fresh = once(5, { ...unarmed, id: 'fresh', claimToken: undefined });
      const taken = once(5, { ...unarmed, id: 'taken' });
      const methods = makeMethods(makeClaimedSchedule());
      methods.getEndedSchedules.mockResolvedValue([fresh, taken]);
      await reconcileOnce(makeDeps(methods));
      expect(methods.armSchedule).toHaveBeenCalledWith(
        'fresh',
        onceAt(fresh.cadence),
        undefined,
        true,
      );
      expect(methods.armSchedule).not.toHaveBeenCalledWith('taken', expect.anything());
      expect(new Set(methods.finishSchedule.mock.calls.map(([id]) => id))).toEqual(
        new Set(['taken']),
      );
    });

    it('removes finished ones after the days the operator keeps them', async () => {
      const methods = makeMethods(makeClaimedSchedule());
      methods.getFinishedSchedules.mockResolvedValue([{ id: 'old', user: 'user-1' }]);
      await reconcileOnce(makeDeps(methods));
      const [before] = methods.getFinishedSchedules.mock.calls[0] as unknown as [Date];
      expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(30 * 86_400_000);
      expect(methods.markScheduleDeleting).toHaveBeenCalledWith('old', 'user-1', before);
    });
  });
});

describe('repeating schedules that end', () => {
  // Half past the hour, away from the hourly run: just after a full hour, that run is before an
  // end an hour ago and may still start. Only the date is held; the engine keeps its timers.
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date('2026-12-01T12:30:00Z'),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  });
  afterEach(() => jest.useRealTimers());

  const inHours = (hours: number) => new Date(Date.now() + hours * 60 * 60_000);
  /** One that runs every hour, due a minute ago, with an end `hours` from now. */
  const ending = (hours: number, over: Partial<FireableSchedule> = {}) =>
    makeClaimedSchedule({
      cadence: { frequency: 'cron', expression: '0 * * * *' },
      endsAt: inHours(hours),
      nextRunAt: inHours(-1 / 60),
      ...over,
    });

  it('fires the last run and leaves nothing armed behind it', async () => {
    const methods = makeMethods(ending(0));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(agentAccess).toHaveBeenCalled();
    expect(methods.disableSchedule).not.toHaveBeenCalled();
    for (const [, next] of methods.advanceSchedule.mock.calls as unknown[][]) {
      expect(next).toBeNull();
    }
  });

  it('keeps the last run due when starting it fails', async () => {
    const methods = makeMethods(ending(0));
    const agentAccess = jest.fn(async () => {
      throw new Error('mongo unavailable');
    });
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(methods.disableSchedule).not.toHaveBeenCalled();
    expect(methods.advanceSchedule).not.toHaveBeenCalled();
  });

  it('finishes one whose last run was missed, which its history says', async () => {
    const methods = makeMethods(ending(-1, { nextRunAt: inHours(-2) }));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(agentAccess).not.toHaveBeenCalled();
    expect(methods.finishSchedule).toHaveBeenCalledWith('sched-1', undefined, undefined);
    expect(methods.recordPendingMissed).toHaveBeenCalledWith('sched-1');
    expect(methods.disableSchedule).not.toHaveBeenCalled();
  });

  it('goes on after a missed run while others are left', async () => {
    const methods = makeMethods(ending(24, { nextRunAt: inHours(-2) }));
    await tickOnce(makeDeps(methods));
    expect(methods.finishSchedule).not.toHaveBeenCalled();
    const [, next] = methods.advanceSchedule.mock.calls[0] as unknown as [string, Date];
    const latestStart = Date.now() - LIMITS.startWithinMinutes * 60_000;
    expect(next.getTime()).toBeGreaterThan(latestStart);
  });

  it('does not fire a run that an older replica armed past the end', async () => {
    const methods = makeMethods(ending(-1));
    const agentAccess = jest.fn(async () => 'ok' as const);
    await tickOnce(makeDeps(methods, { agentAccess }));
    expect(agentAccess).not.toHaveBeenCalled();
    expect(methods.finishSchedule).toHaveBeenCalledWith('sched-1', undefined, undefined);
    expect(methods.recordPendingMissed).not.toHaveBeenCalled();
  });

  it('goes back to no earlier run when it gives up one past the end', async () => {
    const cadence = { frequency: 'cron' as const, expression: '* * * * *' };
    const late = ending(-10 / 60, { cadence, nextRunAt: inHours(-5 / 60) });
    const methods = makeMethods(late);
    await tickOnce(makeDeps(methods));
    expect(methods.advanceSchedule.mock.calls.map(([, next]) => next)).toEqual([null]);
    expect(methods.finishSchedule).toHaveBeenCalledWith('sched-1', undefined, undefined);
  });

  it('are finished by the sweep once no run is left, and armed where one is', async () => {
    const over = ending(-1, { id: 'over', nextRunAt: undefined });
    const open = ending(24, { id: 'open', nextRunAt: undefined });
    const methods = makeMethods(makeClaimedSchedule());
    methods.getEndedSchedules.mockResolvedValue([over, open]);
    await reconcileOnce(makeDeps(methods));
    expect(new Set(methods.finishSchedule.mock.calls.map(([id]) => id))).toEqual(new Set(['over']));
    expect(methods.armSchedule).toHaveBeenCalledWith('open', expect.any(Date));
  });
});

describe('runTick at capacity', () => {
  const held = () => ({
    ...makeMethods(makeClaimedSchedule()),
    revalidateClaim: jest.fn(async () => true),
  });
  /** A live engine: a stopped one declines to start anything before it asks for a place. */
  const liveTick = async (deps: ScheduleEngineDeps): Promise<void> => {
    const engine = startScheduleEngine(deps);
    await engine.runTick();
    engine.stop();
  };
  const full: Partial<ScheduleEngineDeps> = {
    withGlobalCapacitySlot: (async () => 'capacity') as never,
  };

  it('notes that every due schedule found the deployment full', async () => {
    const methods = held();
    await liveTick(makeDeps(methods, full));

    expect(methods.markCapacityFull).toHaveBeenCalledWith(
      expect.any(Date),
      expect.any(Date),
      undefined,
    );
  });

  it("notes only the schedule held back by its owner's lower limit", async () => {
    const methods = held();
    const getLimits = async (user?: ScheduleUserContext) =>
      user ? { ...LIMITS, fireConcurrency: 1 } : LIMITS;
    await liveTick(makeDeps(methods, { ...full, getLimits }));

    expect(methods.markCapacityFull).toHaveBeenCalledWith(expect.any(Date), expect.any(Date), [
      'sched-1',
    ]);
  });
});
