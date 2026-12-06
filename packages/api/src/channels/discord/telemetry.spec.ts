import type { DiscordMetricsSink } from './telemetry';
import { createDiscordTelemetry, discordSnowflakeTime, discordTraceId } from './telemetry';

const allowed: Record<string, string[]> = {
  'discord.ingress.decision': [
    'correlationId',
    'applicationId',
    'path',
    'command',
    'outcome',
    'reason',
    'httpStatus',
    'latencyMs',
    'traceId',
  ],
  'discord.delivery.outcome': [
    'correlationId',
    'applicationId',
    'command',
    'route',
    'attempts',
    'bucketWaitMs',
    'httpStatus',
    'outcome',
    'reason',
  ],
  'discord.worker.decision': [
    'correlationId',
    'applicationId',
    'command',
    'stage',
    'outcome',
    'reason',
    'attempts',
    'lagMs',
  ],
};

const setup = () => {
  const info = jest.fn<void, [string, Record<string, string | number>?]>();
  const metrics: jest.Mocked<DiscordMetricsSink> = {
    ingress: jest.fn(),
    delivery: jest.fn(),
    lag: jest.fn(),
    leases: jest.fn(),
    rateWait: jest.fn(),
    invalid: jest.fn(),
  };
  return { info, metrics, telemetry: createDiscordTelemetry({ logger: { info }, metrics }) };
};
/** Extra keys a careless caller might pass; none may reach a log line. */
const leaked = {
  token: 'interaction-token',
  prompt: 'private prompt',
  actorId: '987654321987',
  guildId: '111222333444',
  channelId: '555666777888',
  label: 'Owner',
};

describe('Discord telemetry', () => {
  it('logs only allowlisted keys even when callers pass wider objects', () => {
    const { info, telemetry } = setup();
    telemetry.ingress({
      ...leaked,
      correlationId: '1300000000000000000',
      applicationId: '123',
      path: 'durable',
      command: 'ask',
      outcome: 'accepted',
      reason: 'ok',
      httpStatus: 200,
      latencyMs: 12.6,
      traceId: '0af7651916cd43dd8448eb211c80319c',
    });
    telemetry.delivery({
      ...leaked,
      correlationId: '1300000000000000000',
      applicationId: '123',
      command: 'ask',
      route: 'PATCH @original',
      attempts: 1,
      bucketWaitMs: 0,
      httpStatus: 200,
      outcome: 'ok',
      reason: 'delivered',
    });
    telemetry.worker({
      ...leaked,
      correlationId: '1300000000000000000',
      applicationId: '123',
      command: 'ask',
      stage: 'processing',
      outcome: 'handoff',
      reason: 'generation_started',
      attempts: 0,
      lagMs: 40,
    });
    expect(info.mock.calls.map(([event]) => event)).toEqual(Object.keys(allowed));
    for (const [event, fields = {}] of info.mock.calls) {
      for (const key of Object.keys(fields)) expect(allowed[event]).toContain(key);
      for (const value of Object.values(fields))
        expect(['string', 'number']).toContain(typeof value);
      expect(JSON.stringify(fields)).not.toMatch(
        /interaction-token|private prompt|987654321987|111222333444|555666777888|Owner/,
      );
    }
    expect(info.mock.calls[0][1]).toMatchObject({ latencyMs: 13, reason: 'ok', path: 'durable' });
  });

  it('drops identifiers and trace ids that are not well formed', () => {
    const { info, telemetry } = setup();
    telemetry.ingress({
      correlationId: 'user@example.com',
      applicationId: 'abc',
      path: 'refused',
      command: 'unknown',
      outcome: 'refused',
      reason: 'malformed_request',
      httpStatus: 401,
      latencyMs: -3,
      traceId: 'not-a-trace',
    });
    expect(info.mock.calls[0][1]).toEqual({
      path: 'refused',
      command: 'unknown',
      outcome: 'refused',
      reason: 'malformed_request',
      httpStatus: 401,
      latencyMs: 0,
    });
  });

  it('records bounded metrics and counts the Discord invalid request budget', () => {
    const { info, metrics, telemetry } = setup();
    telemetry.ingress({
      path: 'ping',
      command: 'ping',
      outcome: 'accepted',
      reason: 'ok',
      httpStatus: 200,
      latencyMs: 150,
    });
    expect(metrics.ingress).toHaveBeenCalledWith('ping', 'ping', 'accepted', 200, 0.15);
    const base = {
      correlationId: '1300000000000000000',
      applicationId: '123',
      command: 'status',
      route: 'PATCH @original',
      attempts: 0,
      bucketWaitMs: 0,
    } as const;
    for (const httpStatus of [200, 401, 403, 404, 429])
      telemetry.delivery({ ...base, httpStatus, outcome: 'discard', reason: 'client_error' });
    telemetry.delivery({
      ...base,
      httpStatus: 429,
      outcome: 'retry',
      reason: 'rate_limited',
      exempt: true,
    });
    expect(metrics.delivery).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(info.mock.calls)).not.toContain('exempt');
    expect(metrics.invalid.mock.calls).toEqual([
      ['123', 401],
      ['123', 403],
      ['123', 429],
    ]);
    const worker = {
      correlationId: '1300000000000000000',
      applicationId: '123',
      command: 'status',
      outcome: 'prepared',
      reason: 'executed',
      lagMs: 2500,
    } as const;
    telemetry.worker({ ...worker, stage: 'processing', attempts: 0 });
    telemetry.worker({ ...worker, stage: 'processing', attempts: 2 });
    telemetry.worker({ ...worker, stage: 'reply', attempts: 0 });
    expect(metrics.lag.mock.calls).toEqual([[2.5]]);
    telemetry.lease(1);
    telemetry.lease(-1);
    telemetry.rate('shared');
    expect(metrics.leases.mock.calls).toEqual([[1], [-1]]);
    expect(metrics.rateWait).toHaveBeenCalledWith('shared');
  });

  it('never throws when the logger or a metric fails', () => {
    const telemetry = createDiscordTelemetry({
      logger: {
        info: () => {
          throw new Error('transport down');
        },
      },
    });
    expect(() =>
      telemetry.ingress({
        path: 'refused',
        command: 'unknown',
        outcome: 'refused',
        reason: 'error',
        httpStatus: 503,
        latencyMs: 1,
      }),
    ).not.toThrow();
  });

  it('parses strict trace context and snowflake time', () => {
    expect(discordTraceId('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01')).toBe(
      '0af7651916cd43dd8448eb211c80319c',
    );
    expect(
      discordTraceId('01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'),
    ).toBeUndefined();
    expect(discordTraceId(undefined)).toBeUndefined();
    expect(discordSnowflakeTime(String(BigInt(1000) << BigInt(22)))).toBe(1420070401000);
    expect(discordSnowflakeTime('invalid')).toBeNaN();
  });
});
