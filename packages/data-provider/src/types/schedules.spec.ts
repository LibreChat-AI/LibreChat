import { z } from 'zod';
import {
  createSchedulePayloadSchema,
  getScheduleMCPDisabledReason,
  isScheduleMCPAuthorizationFailure,
  lateMs,
  projectScheduleMCPReceipt,
  readScheduleMCPOutcomes,
  readScheduleReason,
  scheduleMCPOutcomeSchema,
  scheduleReason,
  updateSchedulePayloadSchema,
} from './schedules';
import { localInstant, simplifyCron } from '../cadence';

it('preserves the previous wire status while providing an optional unattended-auth diagnosis', () => {
  const outcome = {
    server: 'Graph',
    status: 'mcp_configuration_missing' as const,
    detail: 'unattended_auth_required' as const,
  };
  // Represents the schema used by an open tab from before this feature.
  const previousClientSchema = z.object({
    server: z.string(),
    agentId: z.string().optional(),
    status: z.enum([
      'ready',
      'mcp_reauth_required',
      'mcp_configuration_missing',
      'mcp_permission_denied',
      'mcp_unavailable',
    ]),
  });
  expect(previousClientSchema.array().parse([outcome])).toEqual([
    { server: 'Graph', status: 'mcp_configuration_missing' },
  ]);
  expect(scheduleMCPOutcomeSchema.parse(outcome)).toEqual(outcome);
  expect(getScheduleMCPDisabledReason([outcome])).toBe('mcp_configuration_missing');
  expect(
    readScheduleMCPOutcomes(`mcp_configuration_missing: ${JSON.stringify([outcome])}`),
  ).toEqual([outcome]);
});

it('recognizes durable structured denials without treating readiness snapshots as receipts', () => {
  const failure = {
    server: 'warehouse',
    status: 'mcp_reauth_required' as const,
    reason: 'credential_rejected' as const,
    automaticReplay: false as const,
  };
  expect(isScheduleMCPAuthorizationFailure(failure)).toBe(true);
  expect(isScheduleMCPAuthorizationFailure({ ...failure, status: 'ready' })).toBe(false);
  expect(
    isScheduleMCPAuthorizationFailure({ server: 'warehouse', status: 'mcp_reauth_required' }),
  ).toBe(false);
  expect(
    isScheduleMCPAuthorizationFailure({
      server: 'warehouse',
      status: 'mcp_configuration_missing',
      detail: 'unattended_auth_required',
    }),
  ).toBe(true);
});

describe('a server a run was started without', () => {
  const skipped = {
    server: 'Notion',
    status: 'mcp_reauth_required' as const,
    reason: 'consent_revoked' as const,
    recovery: 'authorize' as const,
    automaticReplay: false as const,
    skipped: true as const,
  };
  const { skipped: _mark, ...denied } = skipped;

  it('is carried on the wire with its reason', () => {
    expect(scheduleMCPOutcomeSchema.parse(skipped)).toEqual(skipped);
  });

  it('is not a denial, where the same outcome without the mark is', () => {
    expect(isScheduleMCPAuthorizationFailure(denied)).toBe(true);
    expect(isScheduleMCPAuthorizationFailure(skipped)).toBe(false);
    expect(
      isScheduleMCPAuthorizationFailure({ ...skipped, detail: 'unattended_auth_required' }),
    ).toBe(false);
  });

  it('does not suspend the schedule, and does not hide a server that does', () => {
    expect(getScheduleMCPDisabledReason([denied])).toBe('mcp_reauth_required');
    expect(getScheduleMCPDisabledReason([skipped])).toBeUndefined();
    expect(
      getScheduleMCPDisabledReason([
        skipped,
        { server: 'Linear', status: 'mcp_configuration_missing' },
      ]),
    ).toBe('mcp_configuration_missing');
  });

  it('leaves a successful run successful, and stays apart from a denial of the same server', () => {
    expect(projectScheduleMCPReceipt({ status: 'success', mcp: [skipped] })).toEqual({
      status: 'success',
      mcp: [skipped],
    });
    const settled = projectScheduleMCPReceipt({ status: 'success', mcp: [skipped] }, [denied]);
    expect(settled.status).toBe('error');
    expect(settled.mcp).toEqual([skipped, denied]);
  });
});

it('accepts fixed destinations on create only and keeps the new-chat default', () => {
  const input = {
    name: 'Digest',
    prompt: 'Summarize',
    agent_id: 'agent-1',
    timezone: 'UTC',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    clientRequestId: 'intent',
  };
  const targetConversationId = '32c4f299-95af-45be-83ed-564370b6c036';
  expect(createSchedulePayloadSchema.parse(input)).toMatchObject({ target: 'new' });
  expect(createSchedulePayloadSchema.safeParse({ ...input, targetConversationId }).success).toBe(
    false,
  );
  expect(createSchedulePayloadSchema.safeParse({ ...input, target: 'fixed' }).success).toBe(false);
  expect(
    createSchedulePayloadSchema.parse({ ...input, target: 'fixed', targetConversationId }),
  ).toMatchObject({
    target: 'fixed',
    targetConversationId,
  });
  expect(
    updateSchedulePayloadSchema.safeParse({ name: 'Edit', targetConversationId }).success,
  ).toBe(false);
  expect(updateSchedulePayloadSchema.safeParse({ name: 'Edit', target: 'fixed' }).success).toBe(
    false,
  );
});

describe('one-time schedules', () => {
  const base = {
    name: 'Check',
    prompt: 'Check again',
    agent_id: 'agent_1',
    timezone: 'Europe/Berlin',
    clientRequestId: 'request-1',
  };
  const accepts = (over: Record<string, unknown>) =>
    createSchedulePayloadSchema.safeParse({ ...base, ...over }).success;
  const at = '2099-07-01T07:00:00.000Z';

  it('take one moment with its offset', () => {
    expect(accepts({ cadence: { frequency: 'once', at } })).toBe(true);
    expect(accepts({ cadence: { frequency: 'once', at: '2099-07-01T09:00' } })).toBe(false);
    expect(accepts({ cadence: { frequency: 'once' } })).toBe(false);
  });
});

describe('localInstant', () => {
  const read = (local: string, zone: string) => localInstant(local, zone)?.toISOString();

  it('reads a clock in its zone, on either side of a change of the clocks', () => {
    expect(read('2026-07-01T09:00', 'Europe/Berlin')).toBe('2026-07-01T07:00:00.000Z');
    expect(read('2026-12-01T09:00', 'Europe/Berlin')).toBe('2026-12-01T08:00:00.000Z');
    expect(read('2026-07-01T09:00', 'Asia/Kolkata')).toBe('2026-07-01T03:30:00.000Z');
  });

  it('reads nothing from a day that does not exist', () => {
    expect(localInstant('2026-02-31T09:00', 'UTC')).toBeNull();
    expect(localInstant('', 'UTC')).toBeNull();
  });
});

describe('simplifyCron', () => {
  it.each([
    ['15 * * * *', { frequency: 'hourly', hour: 0, minute: 15 }],
    ['0 9 * * *', { frequency: 'daily', hour: 9, minute: 0 }],
    ['0 9 * * 1-5', { frequency: 'weekdays', hour: 9, minute: 0 }],
    ['0 9 * * 1,3', { frequency: 'weekly', hour: 9, minute: 0, daysOfWeek: [1, 3] }],
    ['*/5 * * * *', { frequency: 'cron', expression: '*/5 * * * *' }],
    ['0 9 1 * *', { frequency: 'cron', expression: '0 9 1 * *' }],
    ['0 9 * * 7', { frequency: 'cron', expression: '0 9 * * 7' }],
    ['0 9,17 * * *', { frequency: 'cron', expression: '0 9,17 * * *' }],
  ])('reads %s', (expression, cadence) => {
    expect(simplifyCron(expression)).toEqual(cadence);
  });
});

it('calls a run late only past the delay any run may have', () => {
  const due = '2026-12-01T09:00:00.000Z';
  expect(lateMs(due, '2026-12-01T09:04:59.000Z')).toBe(0);
  expect(lateMs(due, '2026-12-01T12:00:00.000Z')).toBe(3 * 60 * 60_000);
});

describe('scheduleReason', () => {
  it.each([
    [undefined, {}],
    [90, {}],
    [1, { agentId: 'agent_a-1' }],
    [undefined, { agentId: 'agent_1' }],
    [7, { allTools: true }],
  ])('is read back as it was written: %s %j', (days, access) => {
    const agent = 'Id: x. Agent: $& helper';
    const written = { agent, ...(days && { days }), ...access };
    expect(readScheduleReason(scheduleReason(agent, days, access))).toEqual(written);
  });
});
