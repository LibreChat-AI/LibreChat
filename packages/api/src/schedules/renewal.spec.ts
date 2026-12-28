import { logger } from '@librechat/data-schemas';
import type { ISchedule } from '@librechat/data-schemas';
import { createScheduleRenewal, stoppedByExpiry } from './renewal';
import { DEFAULT_SCHEDULE_LIMITS } from './types';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const owner = { ownerId: 'user-1', tenantId: null };
const { signal } = new AbortController();
const expired = {
  server: 'warehouse',
  status: 'mcp_reauth_required',
  reason: 'consent_expired',
} as const;

const schedule = (overrides: Partial<ISchedule> = {}) =>
  ({
    id: 'schedule-1',
    agent_id: 'agent-1',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'UTC',
    enabled: true,
    configRevision: 2,
    mcpConsent: { revision: 'grant-1' },
    ...overrides,
  }) as ISchedule;

const stopped = (overrides: Partial<ISchedule> = {}) =>
  schedule({
    enabled: false,
    disabledReason: 'mcp_reauth_required',
    lastRun: { status: 'error', firedAt: new Date(), mcp: [expired] },
    ...overrides,
  });

function setup(...schedules: ISchedule[]) {
  const deps = {
    service: {
      refresh: jest.fn(async () => ({
        revision: 'grant-1',
        endedAtMs: 1,
        expiresAtMs: 2,
        renewed: true,
      })),
    },
    methods: {
      getSchedulesByUser: jest.fn(async () => schedules),
      resumeSchedule: jest.fn(async () => true),
    },
    getLimits: jest.fn(async () => DEFAULT_SCHEDULE_LIMITS),
    findOwner: jest.fn(async () => ({ id: 'user-1' })),
    filterOwnedFileIds: jest.fn(async (ids: string[]) => ids),
    markFilesUsed: jest.fn(async () => undefined),
  };
  const renewal = createScheduleRenewal(deps as Parameters<typeof createScheduleRenewal>[0]);
  return { ...deps, renew: () => renewal(owner, { signal, concurrency: 4 }) };
}

beforeEach(() => jest.clearAllMocks());

it('renews what a schedule may use as its owner, and leaves a running one as it is', async () => {
  const s = setup(schedule());
  await s.renew();
  expect(s.service.refresh).toHaveBeenCalledWith(
    {
      scheduleId: 'schedule-1',
      ownerId: 'user-1',
      tenantId: null,
      agentId: 'agent-1',
      invocationMode: 'delegated',
    },
    { signal },
  );
  expect(s.methods.resumeSchedule).not.toHaveBeenCalled();
});

it.each<[string, Partial<ISchedule>]>([
  ['its owner paused', { enabled: false }],
  ['has no run left', { finishedAt: new Date() }],
  ['was never authorized', { mcpConsent: undefined }],
  ['belongs to another tenant', { tenantId: 'tenant-2' }],
])('does not look at a schedule that %s', async (_name, overrides) => {
  const s = setup(schedule(overrides));
  await s.renew();
  expect(s.service.refresh).not.toHaveBeenCalled();
});

it('turns on again a schedule that stopped only because its time had run out', async () => {
  const s = setup(stopped({ file_ids: ['file-1'] }));
  await s.renew();
  expect(s.markFilesUsed).toHaveBeenCalledWith(['file-1'], 'user-1');
  expect(s.methods.resumeSchedule).toHaveBeenCalledWith({
    id: 'schedule-1',
    userId: 'user-1',
    reason: 'mcp_reauth_required',
    configRevision: 2,
    grantRevision: 'grant-1',
    nextRunAt: expect.any(Date),
  });
});

it('turns nothing on where the grant was left alone', async () => {
  const s = setup(stopped());
  s.service.refresh.mockResolvedValue(null as never);
  await s.renew();
  expect(s.methods.resumeSchedule).not.toHaveBeenCalled();
});

it.each<[string, Partial<ISchedule>]>([
  ['stopped for another reason', { disabledReason: 'too_many_failures' }],
  ['runs too often now', { cadence: { frequency: 'hourly', minute: 0, hour: 0 } }],
  ['is past its last day', { endsAt: new Date(0) }],
])('renews the grant but leaves off a schedule that %s', async (_name, overrides) => {
  const s = setup(stopped(overrides));
  s.getLimits.mockResolvedValue({ ...DEFAULT_SCHEDULE_LIMITS, minIntervalMinutes: 120 });
  await s.renew();
  expect(s.service.refresh).toHaveBeenCalled();
  expect(s.methods.resumeSchedule).not.toHaveBeenCalled();
});

it('leaves off a schedule that lost an attachment, which would run without it', async () => {
  const s = setup(stopped({ file_ids: ['file-1', 'file-2'] }));
  s.filterOwnedFileIds.mockResolvedValue(['file-1']);
  await s.renew();
  expect(s.methods.resumeSchedule).not.toHaveBeenCalled();
});

it('goes on with the others when one fails, and logs nothing the failure says', async () => {
  const s = setup(schedule(), schedule({ id: 'schedule-2' }));
  s.service.refresh.mockRejectedValueOnce(new Error('mongodb://secret'));
  await s.renew();
  expect(s.service.refresh).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(jest.mocked(logger.warn).mock.calls)).not.toContain('secret');
});

describe('stoppedByExpiry', () => {
  const mcp = (...outcomes: NonNullable<ISchedule['lastRun']>['mcp'] & object) =>
    stoppedByExpiry(stopped({ lastRun: { status: 'error', firedAt: new Date(), mcp: outcomes } }));

  it('needs every failure of the last run to be the grant running out', () => {
    expect(mcp(expired)).toBe(true);
    expect(mcp(expired, { server: 'ready', status: 'ready' })).toBe(true);
    // A provider that wants a sign-in is not brought back by a renewed grant.
    expect(mcp(expired, { server: 'mail', status: 'mcp_reauth_required' })).toBe(false);
    expect(mcp({ ...expired, reason: 'consent_revoked' })).toBe(false);
    expect(mcp()).toBe(false);
  });
});
