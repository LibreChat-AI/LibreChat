import { createServer } from 'node:net';
import { DEFAULT_CHANNEL_GATEWAY_POLICY } from 'librechat-data-provider';
import { loadBootstrap, loadConfig, resolveGatewayConfig } from './config';
import { startupFailure, systemCode, reportStart, reach } from './startup';
import { ServiceError } from './transport';
import { ChannelClient } from './client';

const SECRET = 'xoxb-private-secret-value-0123456789';
const required = {
  CHANNEL_SERVICE_TOKEN: 'private-service-token-0123456789abcdef',
  CHANNEL_TENANT_ID: 'tenant-1',
  CHANNEL_ID: 'channel-1',
};

/** What the gateway logs when `work` fails at startup. */
function failure(work: () => unknown): Record<string, string> {
  try {
    work();
  } catch (error) {
    return startupFailure(error);
  }
  throw new Error('Startup did not fail');
}

describe('startup failure reasons', () => {
  test('names the invalid settings of the configuration, not their values', () => {
    const fields = failure(() =>
      loadBootstrap({ ...required, PORT: SECRET, API_CALL_TIMEOUT_MS: SECRET }),
    );
    expect(fields.reason).toBe('invalid_configuration');
    expect(fields.settings.split(',').sort()).toEqual(['API_CALL_TIMEOUT_MS', 'PORT']);
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  test('names a removed setting and an invalid service URL', () => {
    expect(failure(() => loadConfig({ ...required, SLACK_NATIVE_SESSIONS: 'true' }))).toEqual({
      reason: 'removed_setting',
      settings: 'SLACK_NATIVE_SESSIONS',
    });
    expect(
      failure(() =>
        loadConfig({ ...required, LIBRECHAT_INTERNAL_URL: `https://user:${SECRET}@host` }),
      ),
    ).toEqual({ reason: 'invalid_service_url', settings: 'LIBRECHAT_INTERNAL_URL' });
  });

  test('names the provider, the tenant binding and the Discord token', () => {
    expect(failure(() => loadBootstrap({ ...required, CHANNEL_PROVIDER: 'irc' }))).toEqual({
      reason: 'invalid_provider',
      settings: 'CHANNEL_PROVIDER',
    });
    expect(failure(() => loadBootstrap({ ...required, CHANNEL_ID: '' }))).toEqual({
      reason: 'tenant_requires_channel',
      settings: 'CHANNEL_ID',
    });
    expect(
      failure(() => loadBootstrap({ CHANNEL_PROVIDER: 'discord', DISCORD_SERVICE_TOKEN: 'short' })),
    ).toEqual({ reason: 'discord_token_invalid', settings: 'DISCORD_SERVICE_TOKEN' });
  });

  test('names the channel policy that the configuration does not meet', () => {
    const config = loadConfig(required);
    expect(failure(() => resolveGatewayConfig(config, DEFAULT_CHANNEL_GATEWAY_POLICY))).toEqual({
      reason: 'socket_token_missing',
      settings: 'SLACK_APP_TOKEN',
    });
    expect(
      failure(() =>
        resolveGatewayConfig(
          { ...config, SLACK_TRANSPORT: 'webhook' },
          DEFAULT_CHANNEL_GATEWAY_POLICY,
        ),
      ),
    ).toEqual({ reason: 'transport_mismatch', settings: 'SLACK_TRANSPORT' });
    expect(
      failure(() =>
        resolveGatewayConfig(config, {
          ...DEFAULT_CHANNEL_GATEWAY_POLICY,
          signatureToleranceSeconds: 0,
        }),
      ),
    ).toEqual({ reason: 'invalid_channel_policy' });
  });

  test.each([
    [401, { reason: 'channel_service_authentication_failed' }],
    [404, { reason: 'channel_binding_unavailable' }],
    [503, { reason: 'channel_service_unavailable' }],
    [418, { reason: 'channel_service_failed', status: '418' }],
  ])('names what LibreChat answered with HTTP %s', (status, fields) => {
    expect(startupFailure(new ServiceError(status))).toEqual(fields);
  });

  test('names a timed-out service call', () => {
    expect(startupFailure(new DOMException('timed out', 'TimeoutError'))).toEqual({
      reason: 'channel_operation_timed_out',
    });
  });

  test('keeps only the system code of a failed listen', async () => {
    const first = createServer();
    await new Promise<void>((resolve) => first.listen(0, '127.0.0.1', resolve));
    const address = first.address();
    if (!address || typeof address === 'string') throw new Error('No test port');
    const { port } = address;
    const second = createServer();
    const error = await new Promise<unknown>((resolve) => {
      second.once('error', resolve);
      second.listen(port, '127.0.0.1');
    });
    first.close();
    expect(systemCode(error)).toBe('EADDRINUSE');
    expect(systemCode(new Error(SECRET))).toBeUndefined();
    expect(systemCode({ code: SECRET })).toBeUndefined();
  });

  test('names a LibreChat that never answered, with only its system code', async () => {
    const refused = Object.assign(new Error(SECRET), { code: 'ECONNREFUSED' });
    const error = await reach(
      Promise.reject(new TypeError('fetch failed', { cause: refused })),
    ).catch((failure: unknown) => failure);
    expect(startupFailure(error)).toEqual({
      reason: 'channel_service_unreachable',
      settings: 'LIBRECHAT_INTERNAL_URL',
      code: 'ECONNREFUSED',
    });
    const refusedByService = new ServiceError(404);
    await expect(reach(Promise.reject(refusedByService))).rejects.toBe(refusedByService);
    await expect(reach(Promise.resolve('bundle'))).resolves.toBe('bundle');
  });

  test('says nothing of an unexpected error but that it was unexpected', () => {
    expect(startupFailure(new Error(SECRET))).toEqual({ reason: 'unexpected' });
  });
});

describe('reportStart', () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const client = (status: number) =>
    new ChannelClient(
      loadConfig({ ...required, LIBRECHAT_INTERNAL_URL: 'http://127.0.0.1:3080/' }),
      jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockResolvedValue(
        status === 204
          ? new Response(null, { status })
          : new Response(JSON.stringify({ error: 'not_found' }), {
              status,
              headers: { 'Content-Type': 'application/json' },
            }),
      ),
    );
  beforeEach(() => jest.clearAllMocks());

  test('runs on when an older LibreChat has no route for the report', async () => {
    const older = client(404);
    await expect(reportStart(() => older.started(), logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('channel_gateway_start_unrecorded');
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('notes nothing when LibreChat records the start', async () => {
    const current = client(204);
    await expect(reportStart(() => current.started(), logger)).resolves.toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
