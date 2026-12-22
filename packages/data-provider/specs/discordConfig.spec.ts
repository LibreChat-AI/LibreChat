import { channelConfigSchema, DEPLOYMENT_ONLY_CONFIG_PATHS } from '../src/config';

describe('Discord deployment policy', () => {
  it('preserves the existing channels shape when Discord is absent', () => {
    expect(channelConfigSchema.parse({ enabled: true })).not.toHaveProperty('discord');
  });

  it('reserves the entire Discord policy for the operator', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['endpoints.agents.channels.discord']).toBe('operator');
  });

  it.each([
    [{}, false, false, false],
    [{ enabled: false, gateway: { enabled: true }, nativeReviews: true }, false, true, true],
    [{ enabled: true }, true, false, false],
    [{ enabled: true, gateway: { enabled: true } }, true, true, false],
    [{ enabled: true, nativeReviews: true }, true, false, true],
    [{ enabled: true, gateway: { enabled: true }, nativeReviews: true }, true, true, true],
  ] as const)('parses the independent opt-ins %j', (discord, enabled, gateway, nativeReviews) => {
    expect(channelConfigSchema.parse({ discord }).discord).toEqual({
      enabled,
      ingress: {
        maxBodyBytes: 65536,
        signatureToleranceSeconds: 300,
        interactionTimeoutMs: 2200,
        ingressConcurrency: 32,
        workerPollMs: 1000,
      },
      edge: {
        manifestLifetimeMs: 30000,
        maxApplications: 1024,
        unknownCacheMs: 2000,
        unknownCacheSize: 1024,
        rereadIntervalMs: 1000,
        rereadWaitMs: 500,
      },
      worker: {
        placement: 'api',
        minPollMs: 100,
        maxPollMs: 2000,
        reclaimMs: 30000,
        streamLength: 4096,
        maxPendingSignals: 64,
        concurrency: 4,
        maxAttempts: 5,
      },
      pacer: {
        invalidThreshold: 3,
        readConcurrency: 3,
        probeDelayMs: 60000,
        maxProbeDelayMs: 3600000,
        timeoutMs: 30000,
      },
      inbox: {
        receiptFallbackMs: 1500,
        leaseMs: 30000,
        scanLimit: 20,
        recoveryCooldownMs: 1000,
        recoveryScanLimit: 8,
        clockRefreshMs: 30000,
        maxPendingPerApplication: 1000,
        maxPendingPerActor: 5,
        maxPendingPerChannel: 100,
        retentionMs: 86400000,
      },
      requestTimeoutMs: 10_000,
      maxResponseBytes: 4_194_304,
      managementPageSize: 50,
      personalLookupConcurrency: 2,
      flowLifetimeMs: 600_000,
      botPermissions: '0',
      applicationClaimTtlMs: 60_000,
      commandRecreationTtlMs: 60_000,
      management: {
        readsPerMinute: 300,
        writesPerMinute: 30,
        metadataCacheMs: 0,
        refusalMemoryMs: 10_000,
        refusalMemorySize: 4096,
        iconRefreshMs: 86_400_000,
        iconConcurrency: 2,
      },
      linking: { mode: 'oauth', proofLifetimeMs: 300_000, pinAttempts: 5 },
      gateway: { enabled: gateway },
      nativeReviews,
    });
  });

  it('bounds the identity proof window and rejects unknown linking modes', () => {
    const parse = (linking: object) => channelConfigSchema.safeParse({ discord: { linking } });
    expect(parse({ proofLifetimeMs: 120_000 }).data?.discord?.linking).toEqual({
      mode: 'oauth',
      proofLifetimeMs: 120_000,
      pinAttempts: 5,
    });
    expect(parse({ mode: 'modal_pin', pinAttempts: 3 }).data?.discord?.linking).toMatchObject({
      mode: 'modal_pin',
      pinAttempts: 3,
    });
    for (const linking of [{ mode: 'button' }, { proofLifetimeMs: 1000 }, { pinAttempts: 0 }])
      expect(parse(linking).success).toBe(false);
  });

  it.each([0, 1.5, 17])('rejects invalid personal lookup concurrency %s', (limit) => {
    expect(
      channelConfigSchema.safeParse({ discord: { personalLookupConcurrency: limit } }).success,
    ).toBe(false);
  });

  it('accepts a deployment override for personal lookup concurrency', () => {
    expect(
      channelConfigSchema.parse({ discord: { personalLookupConcurrency: 4 } }).discord,
    ).toHaveProperty('personalLookupConcurrency', 4);
  });

  it('keeps the management settings a deployment sets', () => {
    const management = { readsPerMinute: 15, writesPerMinute: 30, metadataCacheMs: 45_000 };
    expect(channelConfigSchema.parse({ discord: { management } }).discord?.management).toEqual({
      ...management,
      refusalMemoryMs: 10_000,
      refusalMemorySize: 4096,
      iconRefreshMs: 86_400_000,
      iconConcurrency: 2,
    });
  });

  it.each([
    { readsPerMinute: -1 },
    { readsPerMinute: 601 },
    { writesPerMinute: 1.5 },
    { writesPerMinute: 601 },
    { metadataCacheMs: 60_001 },
    { metadataCacheMs: -1 },
    { iconRefreshMs: -1 },
    { iconConcurrency: 0 },
    { iconConcurrency: 17 },
    { refusalMemoryMs: 60_001 },
    { refusalMemorySize: 0 },
    { burst: 5 },
  ])('rejects out-of-range management settings %j', (management) => {
    expect(channelConfigSchema.safeParse({ discord: { management } }).success).toBe(false);
  });

  it.each([null, { enabled: 'true' }, { gateway: { ingest: true } }, { botToken: 'invalid' }])(
    'rejects malformed or unknown deployment settings',
    (discord) => expect(channelConfigSchema.safeParse({ discord }).success).toBe(false),
  );
});
