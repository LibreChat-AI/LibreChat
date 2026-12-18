import type { ScheduleMCPStatus } from 'librechat-data-provider';
import {
  captureTurnOrigin,
  exemptFromConcurrencyLimiter,
  exemptFromUserLimiter,
  isScheduleFireRequest,
  readScheduleFireContext,
  toWithout,
  readSkippedMCPServers,
  skippedMCPServers,
} from './trigger';
import { asTurn, setTurn } from '~/agents/chat/turn.helper';

function request(manual = false) {
  return {
    ...asTurn({ triggered: true }),
    body: {
      scheduleId: 'spoofed',
      agentTrigger: {
        version: 1,
        deliveryId: 'delivery-1',
        event: {
          id: 'occurrence-1',
          type: 'schedule.occurrence',
          occurredAt: 1_725_000_000_000,
          source: { id: 'schedule-1', type: 'schedule' },
        },
        metadata: { manual, configRevision: 7 },
      },
    },
  };
}

describe('schedule trigger context', () => {
  it('projects a verified generic trigger into schedule lifecycle fields', () => {
    const req = request();

    expect(captureTurnOrigin(req, true)).toEqual({
      scheduleId: 'schedule-1',
      scheduledFor: new Date(1_725_000_000_000).toISOString(),
      manual: false,
      configRevision: 7,
    });
    expect(req.body).toMatchObject({
      scheduleId: 'schedule-1',
      scheduledFor: new Date(1_725_000_000_000).toISOString(),
      scheduleConfigRevision: 7,
    });
    expect(isScheduleFireRequest(req)).toBe(true);
    expect(exemptFromUserLimiter(req)).toBe(true);
    expect(exemptFromConcurrencyLimiter(req)).toBe(true);
  });

  it('keeps manual runs on the interactive user and concurrency limiters', () => {
    const req = request(true);
    captureTurnOrigin(req, true);

    expect(exemptFromUserLimiter(req)).toBe(false);
    expect(exemptFromConcurrencyLimiter(req)).toBe(false);
  });

  it('rejects copied metadata without a verified agent-trigger identity', () => {
    const req = request();
    setTurn(req, { triggered: false });

    expect(readScheduleFireContext(req)).toBeUndefined();
    expect(captureTurnOrigin(req, false)).toBeUndefined();
    expect(req.body.scheduleId).toBe('spoofed');
    expect(isScheduleFireRequest(req)).toBe(false);
  });

  it.each([
    { event: { type: 'schedule.occurrence', occurredAt: 1, source: { id: 's', type: 'webhook' } } },
    {
      event: { type: 'schedule.occurrence', occurredAt: -1, source: { id: 's', type: 'schedule' } },
    },
    {
      event: { type: 'schedule.occurrence', occurredAt: 1, source: { id: 's', type: 'schedule' } },
      metadata: { manual: 'yes' },
    },
  ])('fails closed for malformed schedule trigger metadata', (agentTrigger) => {
    expect(
      readScheduleFireContext({
        ...asTurn({ triggered: true }),
        body: { agentTrigger: { version: 1, ...agentTrigger } },
      }),
    ).toBeUndefined();
  });
});

describe('servers a scheduled run is started without', () => {
  const ready = (server: string) => ({ server, status: 'ready' as const });
  const skipped = (server: string, status: ScheduleMCPStatus = 'mcp_unavailable') => ({
    server,
    status,
    skipped: true as const,
  });
  const marking = (metadata: Record<string, unknown>) => {
    const req = request();
    Object.assign(req.body.agentTrigger.metadata, metadata);
    return req;
  };

  it('reads them from the verified trigger, with every server the check covered', () => {
    const req = marking({
      skip: ['Notion'],
      servers: ['Notion', 'Linear'],
      signIn: ['Notion'],
    });
    expect(captureTurnOrigin(req, true)).toMatchObject({
      skip: ['Notion'],
      servers: ['Notion', 'Linear'],
      signIn: ['Notion'],
    });
    expect(readSkippedMCPServers(req)).toEqual({
      skip: ['Notion'],
      servers: ['Notion', 'Linear'],
      signIn: ['Notion'],
    });
  });

  it('carries none where the trigger names none', () => {
    expect(readScheduleFireContext(request())).not.toHaveProperty('skip');
    const none = readScheduleFireContext(marking({ skip: [], servers: ['Linear'] }));
    expect(none).not.toHaveProperty('skip');
    expect(none).not.toHaveProperty('servers');
  });

  it.each([
    { skip: ['Notion', 7] },
    { skip: 'Notion' },
    { skip: { 0: 'Notion' } },
    { skip: ['Notion'], servers: 'Notion' },
    { skip: ['Notion'], servers: [null] },
    { skip: ['Notion'], signIn: 'Notion' },
  ])('does not treat a trigger with a malformed list as a schedule fire: %j', (metadata) => {
    expect(readScheduleFireContext(marking(metadata))).toBeUndefined();
  });

  it('derives the lists from the outcomes of a check, and none when nothing was skipped', () => {
    expect(
      skippedMCPServers([
        skipped('Notion', 'mcp_reauth_required'),
        skipped('Notion', 'mcp_reauth_required'),
        skipped('Vault'),
        ready('Linear'),
      ]),
    ).toEqual({
      skip: ['Notion', 'Vault'],
      servers: ['Notion', 'Vault', 'Linear'],
      signIn: ['Notion'],
    });
    const unskipped = { server: 'Linear', status: 'mcp_reauth_required' as const };
    expect(skippedMCPServers([unskipped])).toEqual({ skip: [], servers: [], signIn: [] });
  });

  it('reads them back from the outcomes a run row keeps, and nothing where none was skipped', () => {
    expect(toWithout([skipped('Notion', 'mcp_reauth_required'), ready('Linear')])).toEqual({
      skip: ['Notion'],
      servers: ['Notion', 'Linear'],
      signIn: ['Notion'],
    });
    expect(toWithout([ready('Linear')])).toBeUndefined();
  });

  it('hands the run host what the trigger said, and nothing where no server was skipped', () => {
    const occurrence = { scheduleId: 'schedule-1', manual: false };
    // A list with no record of what the check covered is still a list of what to go without.
    expect(
      readSkippedMCPServers({
        ...asTurn({ triggered: true, schedule: { ...occurrence, skippedServers: ['Notion'] } }),
      }),
    ).toEqual({ skip: ['Notion'], servers: [], signIn: [] });
    expect(
      readSkippedMCPServers({
        ...asTurn({ triggered: true, schedule: { ...occurrence, checkedServers: ['Notion'] } }),
      }),
    ).toBeUndefined();
    expect(readSkippedMCPServers(undefined)).toBeUndefined();
  });

  it('are not read from a request that only looks like a trigger', () => {
    const req = marking({ skip: ['Notion'], servers: ['Notion'] });
    expect(captureTurnOrigin(req, false)).toBeUndefined();
    expect(readSkippedMCPServers(req)).toBeUndefined();
    expect(isScheduleFireRequest(req)).toBe(false);
  });
});
