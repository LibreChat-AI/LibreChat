import type { TEndpointsConfig } from './types';

import {
  allowedAddressesSchema,
  agentsEndpointSchema,
  agentBuilderConfigSchema,
  AGENT_BUILDER_FIELDS,
  BASE_ONLY_CONFIG_PATHS,
  BASE_ONLY_CONFIG_SECTIONS,
  DEPLOYMENT_ONLY_CONFIG_PATHS,
  getAllowedAddressEntryIssue,
  DEFAULT_RETAINED_ANSWER_TOKENS,
  DEFAULT_HISTORY_CACHE_MAX_BYTES,
  DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
  bedrockModels,
  configSchema,
  telemetrySchema,
  chatProjectsConfigSchema,
  projectFilesEnabled,
  DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS,
  codeEnvironmentUserConfigSchema,
  interfaceSchema,
  supportsConversationTitleOwnership,
  CODE_ENVIRONMENT_ADMISSION_MAX_MS,
  resolveCommandAdmissionMs,
  excludedKeys,
  MAX_IDLE_POLLING_INTERVAL_MS,
  DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
  DEFAULT_MCP_APP_PERSISTED_BYTES,
  DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
  DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
  MAX_MCP_APP_ACTIVE_VIEWS,
  MAX_MCP_APP_ACTION_PREVIEW_CHARS,
  DEFAULT_MCP_APP_OPERATION_LIMITS,
  MAX_MCP_APP_PERSISTED_BYTES,
  resolveMCPAppRateLimits,
  resolveMCPAppsPolicy,
  resolveSkillLearningConfig,
  resolveMCPFileTransferPolicy,
  DEFAULT_MCP_FILE_TRANSFER_MAX_FILES,
  DEFAULT_MCP_FILE_TRANSFER_MAX_FILE_BYTES,
  DEFAULT_MCP_FILE_TRANSFER_MAX_TOTAL_BYTES,
  DEFAULT_MODEL_FETCH_TIMEOUT_MS,
  MAX_MODEL_FETCH_TIMEOUT_MS,
  endpointSchema,
  azureEndpointSchema,
  isTwoFactorPolicyProvider,
  resolveEndpointType,
  webSearchSchema,
  isSafeLinkUrl,
  DEFAULT_CHANNEL_GATEWAY_POLICY,
  channelGatewayWirePolicySchema,
} from './config';

describe('stream runtime reconciliation', () => {
  it('accepts a startup-only override and defaults the stream block to eight attempts', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['server.streams']).toBe('startup');
    expect(
      configSchema.parse({ version: '1.3.18', server: { streams: {} } }).server.streams,
    ).toEqual({ maxRuntimeReconcileAttempts: 8 });
    expect(
      configSchema.parse({
        version: '1.3.18',
        server: { streams: { maxRuntimeReconcileAttempts: 2 } },
      }).server.streams,
    ).toEqual({ maxRuntimeReconcileAttempts: 2 });
  });

  it.each([0, 1.5, 33, Infinity, '2'])('rejects an invalid attempt limit %p', (value) => {
    expect(
      configSchema.safeParse({
        version: '1.3.18',
        server: { streams: { maxRuntimeReconcileAttempts: value } },
      }).success,
    ).toBe(false);
  });
});

describe('local configuration cache limits', () => {
  it('defaults an explicit block and keeps the policy deployment-only', () => {
    expect(configSchema.parse({ version: '1.3.18' }).configCache).toBeUndefined();
    expect(configSchema.parse({ version: '1.3.18', configCache: {} }).configCache).toEqual({
      maxBytes: 16 * 1024 * 1024,
      maxEntries: 1000,
    });
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS.configCache).toBe('operator');
  });

  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '100'])(
    'rejects invalid bounds %p',
    (value) => {
      for (const field of ['maxBytes', 'maxEntries']) {
        expect(
          configSchema.safeParse({ version: '1.3.18', configCache: { [field]: value } }).success,
        ).toBe(false);
      }
    },
  );

  it('reads author-order limits from deployment config independently', () => {
    const config = configSchema.parse({
      version: '1.3.18',
      authorOrderCache: { maxBytes: 4096, maxEntries: 2 },
      configCache: {},
    });
    expect(config.authorOrderCache).toEqual({ maxBytes: 4096, maxEntries: 2 });
    expect(config.configCache?.maxEntries).toBe(1000);
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS.authorOrderCache).toBe('operator');
  });

  it('accepts explicit positive bounds and rejects unknown settings', () => {
    expect(
      configSchema.parse({ version: '1.3.18', configCache: { maxBytes: 4096, maxEntries: 2 } })
        .configCache,
    ).toEqual({ maxBytes: 4096, maxEntries: 2 });
    expect(configSchema.safeParse({ version: '1.3.18', configCache: { maxSize: 1 } }).success).toBe(
      false,
    );
  });
});

describe('server readiness checks', () => {
  it('defaults Redis on, and OIDC and the database off', () => {
    expect(configSchema.parse({ version: '1.3.18' }).server.readiness.checks).toEqual({
      redis: true,
      oidc: false,
      database: false,
    });
  });

  it('allows individual readiness checks to be configured', () => {
    expect(
      configSchema.parse({
        version: '1.3.18',
        server: { readiness: { checks: { redis: false, oidc: true, database: true } } },
      }).server.readiness.checks,
    ).toEqual({ redis: false, oidc: true, database: true });
  });

  it('defaults omitted checks and rejects unknown checks', () => {
    expect(
      configSchema.parse({ version: '1.3.18', server: { readiness: { checks: { oidc: true } } } })
        .server.readiness.checks,
    ).toEqual({ redis: true, oidc: true, database: false });
    expect(
      configSchema.safeParse({
        version: '1.3.18',
        server: { readiness: { checks: { mongo: true } } },
      }).success,
    ).toBe(false);
  });
});

describe('server readiness silence', () => {
  const read = (readiness?: object) =>
    configSchema.safeParse({ version: '1.3.18', ...(readiness && { server: { readiness } }) });

  it('is 5 seconds by default, whichever part of the section is given', () => {
    for (const readiness of [undefined, {}, { checks: { database: true } }]) {
      expect(read(readiness).data?.server.readiness.silentMs).toBe(5000);
    }
  });

  it('accepts 3 seconds to 5 minutes', () => {
    expect(read({ silentMs: 3000 }).data?.server.readiness.silentMs).toBe(3000);
    expect(read({ silentMs: 300_000 }).success).toBe(true);
    for (const silentMs of [2999, 300_001, 4000.5, '5000']) {
      expect(read({ silentMs }).success).toBe(false);
    }
  });
});

describe('independent browser replay opt-in', () => {
  it('preserves absent configuration for existing environment-based RUM deployments', () => {
    expect(configSchema.parse({ version: '1.3.17' }).telemetry).toBeUndefined();
    expect(telemetrySchema.parse({ rum: { enabled: true } })).toEqual({ rum: { enabled: true } });
  });

  it('defaults an explicitly configured replay block to off', () => {
    expect(telemetrySchema.parse({ rum: { enabled: true, sessionReplay: {} } })).toEqual({
      rum: { enabled: true, sessionReplay: { enabled: false } },
    });
  });

  it.each([
    { rum: { sessionReplay: { enabled: 'true' } } },
    { rum: { sessionReplay: { enable: false } } },
    { rum: { enable: true } },
  ])('rejects invalid or misspelled policy %p', (telemetry) => {
    expect(telemetrySchema.safeParse(telemetry).success).toBe(false);
  });
});

describe('telemetry.stackTraceLimit', () => {
  it('stays absent unless configured, so the process default applies', () => {
    expect(telemetrySchema.parse({})).toEqual({});
    expect(telemetrySchema.parse({ stackTraceLimit: 50 })).toEqual({ stackTraceLimit: 50 });
  });

  it.each([0, -1, 2.5, 1001, '50'])('rejects %p', (stackTraceLimit) => {
    expect(telemetrySchema.safeParse({ stackTraceLimit }).success).toBe(false);
  });
});
import { EModelEndpoint, isDocumentSupportedProvider } from './schemas';
import { getEndpointFileConfig, mergeFileConfig } from './file-config';
import { DEFAULT_MCP_APP_CSP_LIMITS } from './mcp/csp';
import { modelSpecSubagentsSchema, tModelSpecSchema } from './models';

const endpointsConfig: TEndpointsConfig = {
  [EModelEndpoint.openAI]: { userProvide: false, order: 0 },
  [EModelEndpoint.agents]: { userProvide: false, order: 1 },
  [EModelEndpoint.anthropic]: { userProvide: false, order: 6 },
  [EModelEndpoint.bedrock]: { userProvide: false, order: 7 },
  Moonshot: { type: EModelEndpoint.custom, userProvide: false, order: 9999 },
  'Some Endpoint': { type: EModelEndpoint.custom, userProvide: false, order: 9999 },
  Gemini: { type: EModelEndpoint.custom, userProvide: false, order: 9999 },
};

describe('host-side file edit limits', () => {
  it('keeps configuration optional and resolves safe defaults when configured', () => {
    expect(agentsEndpointSchema.parse({}).hostFileEdits).toBeUndefined();
    expect(agentsEndpointSchema.parse({ hostFileEdits: {} }).hostFileEdits).toEqual({
      maxEdits: 100,
      maxWorkBytes: 67108864,
      maxOccurrences: 100000,
      timeoutMs: 2000,
      maxConcurrent: 2,
    });
  });
  it.each([
    { maxEdits: 101 },
    { maxEdits: 0 },
    { maxWorkBytes: 0 },
    { maxOccurrences: 1000001 },
    { timeoutMs: 0 },
    { timeoutMs: 10001 },
    { maxConcurrent: 9 },
    { maxConcurrent: 1.5 },
    { ignored: true },
  ])('rejects unsafe limits %p', (hostFileEdits) => {
    expect(agentsEndpointSchema.safeParse({ hostFileEdits }).success).toBe(false);
  });
});

describe('skill deletion worker config', () => {
  it('defaults and accepts deployment-specific sweep timing', () => {
    expect(configSchema.parse({ version: '1.0' }).skillDeletion).toEqual({
      finalizationEnabled: false,
      sweepIntervalMs: 60_000,
      claimLeaseMs: 120_000,
      batchSize: 100,
      recheckIntervalMs: 3_600_000,
    });
    expect(
      configSchema.parse({ version: '1.0', skillDeletion: { claimLeaseMs: 180_000 } })
        .skillDeletion,
    ).toEqual({
      finalizationEnabled: false,
      sweepIntervalMs: 60_000,
      claimLeaseMs: 180_000,
      batchSize: 100,
      recheckIntervalMs: 3_600_000,
    });
    expect(
      configSchema.parse({ version: '1.0', skillDeletion: { finalizationEnabled: true } })
        .skillDeletion.finalizationEnabled,
    ).toBe(true);
  });

  it('rejects invalid sweep timing', () => {
    expect(
      configSchema.safeParse({ version: '1.0', skillDeletion: { sweepIntervalMs: 999 } }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ version: '1.0', skillDeletion: { recheckIntervalMs: 999 } }).success,
    ).toBe(false);
  });
});

describe('agent builder config', () => {
  it('is absent by default and fills the list defaults when the block is present', () => {
    expect(agentsEndpointSchema.parse({}).builder).toBeUndefined();
    expect(agentsEndpointSchema.parse({ builder: { list: {} } }).builder).toEqual({
      list: { defaultLimit: 20, maxLimit: 50 },
    });
    expect(agentBuilderConfigSchema.parse({ list: { maxLimit: 80 } })).toEqual({
      list: { defaultLimit: 20, maxLimit: 80 },
    });
  });

  it('caps an omitted defaultLimit at a smaller maxLimit', () => {
    expect(agentBuilderConfigSchema.parse({ list: { maxLimit: 10 } })).toEqual({
      list: { defaultLimit: 10, maxLimit: 10 },
    });
  });

  it('accepts a default equal to the maximum', () => {
    expect(
      agentBuilderConfigSchema.safeParse({ list: { defaultLimit: 5, maxLimit: 5 } }).success,
    ).toBe(true);
  });

  it.each([
    { defaultLimit: 30, maxLimit: 10 },
    { defaultLimit: 60 },
    { defaultLimit: 0 },
    { maxLimit: 101 },
    { defaultLimit: 2.5 },
    { pageSize: 10 },
  ])('rejects list %p', (list) => {
    expect(agentBuilderConfigSchema.safeParse({ list }).success).toBe(false);
  });

  it('reports a default above the maximum on defaultLimit', () => {
    const result = agentBuilderConfigSchema.safeParse({ list: { defaultLimit: 30, maxLimit: 10 } });
    expect(result.success === false && result.error.issues[0]?.path).toEqual([
      'list',
      'defaultLimit',
    ]);
  });
});

describe('stream keepalive interval', () => {
  it('defaults to 25 seconds and accepts 0 to disable', () => {
    expect(agentsEndpointSchema.parse({}).streamKeepaliveIntervalMs).toBe(25_000);
    expect(
      agentsEndpointSchema.parse({ streamKeepaliveIntervalMs: 0 }).streamKeepaliveIntervalMs,
    ).toBe(0);
  });

  it.each([1, 999])('rejects a sub-second interval of %p ms', (streamKeepaliveIntervalMs) => {
    expect(agentsEndpointSchema.safeParse({ streamKeepaliveIntervalMs }).success).toBe(false);
  });
});

describe('Redis generation lease', () => {
  it('defaults on, accepts overrides, and supports explicit opt-out', () => {
    expect(agentsEndpointSchema.parse({}).redisGenerationLease).toEqual({
      ttlMs: 10000,
      graceMs: 2000,
      recoverAfterMs: 30000,
      startWithinMs: 120000,
    });
    expect(
      agentsEndpointSchema.parse({ redisGenerationLease: { ttlMs: 5000, recoverAfterMs: 60000 } })
        .redisGenerationLease,
    ).toEqual({ ttlMs: 5000, graceMs: 2000, recoverAfterMs: 60000, startWithinMs: 120000 });
    const startWithin = (startWithinMs: number) =>
      agentsEndpointSchema.safeParse({ redisGenerationLease: { startWithinMs } }).success;
    expect([74999, 75000, 1200000, 1200001].map(startWithin)).toEqual([false, true, true, false]);
    expect(agentsEndpointSchema.parse({ redisGenerationLease: false }).redisGenerationLease).toBe(
      false,
    );
  });
});

describe('Redis finalization recovery', () => {
  it.each([
    [undefined, 30_000],
    [1200, 1200],
    [0, 0],
  ])('parses %s with a %s ms budget', (timeout, expected) => {
    const config = configSchema.parse({
      version: '1.0',
      endpoints: { agents: { redisFinalizationRecoveryTimeoutMs: timeout } },
    });
    expect(config.endpoints?.agents?.redisFinalizationRecoveryTimeoutMs).toBe(expected);
  });

  it.each([-1, 1.5, 300_001])('rejects a retry budget of %p', (timeout) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { redisFinalizationRecoveryTimeoutMs: timeout } },
      }).success,
    ).toBe(false);
  });
});

describe('authenticated 2FA management rate limits', () => {
  it('accepts an account budget and defaults an empty configuration to seven requests', () => {
    for (const [input, expected] of [
      [{}, 7],
      [{ requestsPerFiveMinutes: 3 }, 3],
    ] as const) {
      const result = configSchema.parse({
        version: '1.0',
        rateLimits: { twoFactorManagement: input },
      });
      expect(result.rateLimits?.twoFactorManagement?.requestsPerFiveMinutes).toBe(expected);
    }
  });

  it.each([0, -1, 1, 2, 1.5, Infinity, '7'])('rejects an invalid budget: %s', (value) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        rateLimits: { twoFactorManagement: { requestsPerFiveMinutes: value } },
      }).success,
    ).toBe(false);
  });
});

describe('tenant-scoped custom endpoints', () => {
  const endpoint = {
    name: 'Private Gateway',
    apiKey: 'test-key',
    baseURL: 'https://gateway.example',
    models: { default: ['test-model'] },
  };

  it('keeps unscoped endpoints backward compatible', () => {
    expect(endpointSchema.parse(endpoint)).not.toHaveProperty('tenantId');
  });

  it.each(['tenant-a', 'tenant_123.example', '-tenant', 'a'.repeat(128)])(
    'preserves the exact valid tenant ID %s',
    (tenantId) => {
      expect(endpointSchema.parse({ ...endpoint, tenantId }).tenantId).toBe(tenantId);
      expect(
        configSchema.parse({ version: '1.2.1', endpoints: { custom: [{ ...endpoint, tenantId }] } })
          .endpoints?.custom?.[0].tenantId,
      ).toBe(tenantId);
    },
  );

  it.each([
    '',
    ' ',
    ' tenant-a',
    'tenant-a ',
    'tenant a',
    'tenant/a',
    'tenant:a',
    'tenant\\a',
    'tenant😀',
    '__SYSTEM__',
    'a'.repeat(129),
  ])('rejects the unreachable tenant ID %j', (tenantId) => {
    expect(endpointSchema.safeParse({ ...endpoint, tenantId }).success).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        endpoints: { custom: [{ ...endpoint, tenantId }] },
      }).success,
    ).toBe(false);
  });

  describe('custom endpoint model fetch timeout', () => {
    it.each([1, DEFAULT_MODEL_FETCH_TIMEOUT_MS, 15_000, MAX_MODEL_FETCH_TIMEOUT_MS])(
      'accepts valid models.fetchTimeoutMs value %j',
      (fetchTimeoutMs) => {
        const custom = {
          ...endpoint,
          models: { default: ['test-model'], fetch: true, fetchTimeoutMs },
        };
        expect(endpointSchema.parse(custom).models.fetchTimeoutMs).toBe(fetchTimeoutMs);
        expect(
          configSchema.parse({ version: '1.2.1', endpoints: { custom: [custom] } }).endpoints
            ?.custom?.[0].models?.fetchTimeoutMs,
        ).toBe(fetchTimeoutMs);
      },
    );

    it.each([-1, 0, 1.5, MAX_MODEL_FETCH_TIMEOUT_MS + 1, Infinity, '15000'])(
      'rejects invalid models.fetchTimeoutMs value %j',
      (fetchTimeoutMs) => {
        const custom = {
          ...endpoint,
          models: { default: ['test-model'], fetch: true, fetchTimeoutMs },
        };
        expect(endpointSchema.safeParse(custom).success).toBe(false);
        expect(
          configSchema.safeParse({ version: '1.2.1', endpoints: { custom: [custom] } }).success,
        ).toBe(false);
      },
    );
  });
});

describe('agent model response timeouts', () => {
  it('ships finite defaults and accepts explicit overrides including disabled timeouts', () => {
    expect(agentsEndpointSchema.parse({})).toMatchObject({
      modelResponseBodyTimeoutMs: 900_000,
      modelResponseHeadersTimeoutMs: 300_000,
    });
    expect(
      agentsEndpointSchema.parse({
        modelResponseBodyTimeoutMs: 1_800_000,
        modelResponseHeadersTimeoutMs: 0,
      }),
    ).toMatchObject({
      modelResponseBodyTimeoutMs: 1_800_000,
      modelResponseHeadersTimeoutMs: 0,
    });
  });

  it('rejects negative, fractional, and over-one-day values', () => {
    for (const value of [-1, 1.5, 86_400_001]) {
      expect(agentsEndpointSchema.safeParse({ modelResponseBodyTimeoutMs: value }).success).toBe(
        false,
      );
      expect(agentsEndpointSchema.safeParse({ modelResponseHeadersTimeoutMs: value }).success).toBe(
        false,
      );
    }
  });
});

describe('repository instruction configuration', () => {
  const defaults = {
    enabled: true,
    timeoutMs: 2000,
    maxBytes: 32768,
    files: ['AGENTS.md', 'CLAUDE.md'],
  };

  it('defaults to loading either file within the worker cap, and bounds operator overrides', () => {
    expect(agentsEndpointSchema.parse({}).repositoryInstructions).toBeUndefined();
    expect(
      agentsEndpointSchema.parse({ repositoryInstructions: {} }).repositoryInstructions,
    ).toEqual(defaults);
    expect(
      agentsEndpointSchema.parse({
        repositoryInstructions: {
          enabled: false,
          timeoutMs: 5000,
          maxBytes: 8192,
          files: ['AGENTS.md'],
        },
      }).repositoryInstructions,
    ).toEqual({ enabled: false, timeoutMs: 5000, maxBytes: 8192, files: ['AGENTS.md'] });
    for (const timeoutMs of [0, 99, 30_001, 1.5]) {
      expect(
        agentsEndpointSchema.safeParse({ repositoryInstructions: { timeoutMs } }).success,
      ).toBe(false);
    }
    for (const maxBytes of [1023, 32769, 2048.5]) {
      expect(agentsEndpointSchema.safeParse({ repositoryInstructions: { maxBytes } }).success).toBe(
        false,
      );
    }
    for (const files of [[], ['README.md'], 'AGENTS.md']) {
      expect(agentsEndpointSchema.safeParse({ repositoryInstructions: { files } }).success).toBe(
        false,
      );
    }
  });
});

describe('workspace attachment configuration', () => {
  it('defaults the copy budget to ten seconds and bounds operator overrides', () => {
    expect(agentsEndpointSchema.parse({}).workspaceAttachments).toBeUndefined();
    expect(agentsEndpointSchema.parse({ workspaceAttachments: {} }).workspaceAttachments).toEqual({
      timeoutMs: 10_000,
      concurrency: 3,
    });
    expect(
      agentsEndpointSchema.parse({ workspaceAttachments: { timeoutMs: 30_000 } })
        .workspaceAttachments,
    ).toEqual({ timeoutMs: 30_000, concurrency: 3 });
    for (const concurrency of [0, 17, 1.5]) {
      expect(
        agentsEndpointSchema.safeParse({ workspaceAttachments: { concurrency } }).success,
      ).toBe(false);
    }
    for (const timeoutMs of [0, 999, 120_001, 1.5]) {
      expect(agentsEndpointSchema.safeParse({ workspaceAttachments: { timeoutMs } }).success).toBe(
        false,
      );
    }
  });
});

describe('inactive history payload budget', () => {
  it('defaults the budget with and without an interface block', () => {
    expect(interfaceSchema.parse({}).historyCacheMaxBytes).toBe(DEFAULT_HISTORY_CACHE_MAX_BYTES);
    expect(interfaceSchema.parse(undefined).historyCacheMaxBytes).toBe(
      DEFAULT_HISTORY_CACHE_MAX_BYTES,
    );
  });

  it('accepts zero to disable the inactive-history grace', () => {
    expect(interfaceSchema.parse({ historyCacheMaxBytes: 0 }).historyCacheMaxBytes).toBe(0);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '8MB'])(
    'rejects an invalid payload budget %p',
    (historyCacheMaxBytes) => {
      expect(interfaceSchema.safeParse({ historyCacheMaxBytes }).success).toBe(false);
    },
  );
});

describe('shared-link QR configuration', () => {
  it('defaults QR sharing to enabled', () => {
    expect(interfaceSchema.parse(undefined).sharedLinks).toMatchObject({ qrCode: true });
  });

  it.each([true, false])('accepts qrCode: %s alongside other shared-link options', (qrCode) => {
    expect(interfaceSchema.parse({ sharedLinks: { share: true, qrCode } }).sharedLinks).toEqual({
      share: true,
      qrCode,
    });
  });
});

describe('steer escalation confirmation timeout', () => {
  it('defaults to the existing ten-second confirmation window', () => {
    expect(interfaceSchema.parse({}).steerArmConfirmationTimeoutMs).toBe(
      DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS,
    );
    expect(configSchema.parse({ version: '1.0' }).interface?.steerArmConfirmationTimeoutMs).toBe(
      DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS,
    );
  });

  it('accepts a configured confirmation window', () => {
    expect(
      configSchema.parse({
        version: '1.0',
        interface: { steerArmConfirmationTimeoutMs: 30_000 },
      }).interface?.steerArmConfirmationTimeoutMs,
    ).toBe(30_000);
  });

  it.each([0, -1, 1.5, 2_147_483_648, '30s'])('rejects invalid confirmation window %p', (value) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        interface: { steerArmConfirmationTimeoutMs: value },
      }).success,
    ).toBe(false);
  });
});

describe('agent builder configuration', () => {
  const parse = (builder: unknown) =>
    configSchema.safeParse({ version: '1.0.0', endpoints: { agents: { builder } } });
  const issuePaths = (builder: unknown) => {
    const result = parse(builder);
    return result.success ? [] : [...new Set(result.error.issues.map((i) => i.path.join('.')))];
  };

  it('has no block by default, which offers no write operation', () => {
    expect(agentsEndpointSchema.parse({}).builder).toBeUndefined();
    expect(agentsEndpointSchema.parse({ builder: {} }).builder).toEqual({});
  });

  it('accepts a create operation that lists provider and model', () => {
    const result = parse({ create: { fields: ['name', 'provider', 'model', 'tools'] } });
    expect(result.success).toBe(true);
    expect(result.data?.endpoints?.agents?.builder).toEqual({
      create: { fields: ['name', 'provider', 'model', 'tools'] },
    });
  });

  it('accepts create next to list in the same block', () => {
    const result = parse({ list: { maxLimit: 10 }, create: { fields: ['provider', 'model'] } });
    expect(result.data?.endpoints?.agents?.builder).toEqual({
      list: { defaultLimit: 10, maxLimit: 10 },
      create: { fields: ['provider', 'model'] },
    });
  });

  it('rejects a field name the code does not know', () => {
    expect(issuePaths({ create: { fields: ['provider', 'model', 'avatar'] } })).toEqual([
      'endpoints.agents.builder.create.fields.2',
    ]);
  });

  it('rejects create.fields without provider and model', () => {
    expect(issuePaths({ create: { fields: ['name', 'model'] } })).toEqual([
      'endpoints.agents.builder.create.fields',
    ]);
    expect(issuePaths({ create: { fields: ['name', 'provider'] } })).toEqual([
      'endpoints.agents.builder.create.fields',
    ]);
  });

  it('requires fields for a listed operation', () => {
    expect(issuePaths({ create: {} })).toEqual(['endpoints.agents.builder.create.fields']);
    expect(issuePaths({ create: { fields: [] } })).toEqual([
      'endpoints.agents.builder.create.fields',
    ]);
  });

  it('accepts an update operation with any known fields and requires its fields', () => {
    const result = parse({ update: { fields: ['description', 'tools'] } });
    expect(result.success).toBe(true);
    expect(result.data?.endpoints?.agents?.builder).toEqual({
      update: { fields: ['description', 'tools'] },
    });
    expect(issuePaths({ update: {} })).toEqual(['endpoints.agents.builder.update.fields']);
    expect(issuePaths({ update: { fields: [] } })).toEqual([
      'endpoints.agents.builder.update.fields',
    ]);
    expect(issuePaths({ update: { fields: ['description', 'avatar'] } })).toEqual([
      'endpoints.agents.builder.update.fields.1',
    ]);
  });

  it('rejects an operation or option it does not know', () => {
    expect(parse({ delete: { fields: ['name'] } }).success).toBe(false);
    expect(parse({ create: { fields: ['provider', 'model'], all: true } }).success).toBe(false);
  });

  it('knows exactly the documented fields', () => {
    expect(AGENT_BUILDER_FIELDS).toEqual([
      'name',
      'description',
      'instructions',
      'provider',
      'model',
      'tools',
    ]);
  });
});

describe('session read budgets', () => {
  const parse = (sessionReadBudgets: unknown) =>
    configSchema.safeParse({ version: '1.3.0', endpoints: { agents: { sessionReadBudgets } } });

  it('keeps the switch off and resolves omitted fields to the original budgets', () => {
    expect(parse(undefined).data?.endpoints?.agents).toMatchObject({ sessionReads: false });
    expect(parse({}).data?.endpoints?.agents?.sessionReadBudgets).toEqual({
      timeoutMs: 2000,
      ledgerRows: 500,
      excerptChars: 1600,
      excerptParts: 16,
    });
    expect(
      parse({ timeoutMs: 10_000, ledgerRows: 1, excerptParts: 2 }).data?.endpoints?.agents
        ?.sessionReadBudgets,
    ).toEqual({
      timeoutMs: 10_000,
      ledgerRows: 1,
      excerptChars: 1600,
      excerptParts: 2,
    });
  });

  it.each([
    ['timeoutMs', 99],
    ['timeoutMs', 10_001],
    ['timeoutMs', '2000'],
    ['ledgerRows', 0],
    ['ledgerRows', 501],
    ['ledgerRows', 1.5],
    ['excerptChars', 0],
    ['excerptChars', 1601],
    ['excerptParts', 0],
    ['excerptParts', 17],
    ['unknown', 1],
  ])('rejects %s = %p', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('linked instructions configuration', () => {
  it('defaults optional reads and the native cache TTL, and bounds operator overrides', () => {
    expect(agentsEndpointSchema.parse({}).linkedInstructions).toBeUndefined();
    expect(agentsEndpointSchema.parse({ linkedInstructions: {} }).linkedInstructions).toEqual({
      timeoutMs: 2000,
      native: { cacheTtlMs: 300_000, cacheClearTimeoutMs: 1000 },
      langfuse: { enabled: false },
    });
    expect(
      agentsEndpointSchema.parse({
        linkedInstructions: { timeoutMs: 5000, native: { cacheTtlMs: 0 } },
      }).linkedInstructions,
    ).toEqual({
      timeoutMs: 5000,
      native: { cacheTtlMs: 0, cacheClearTimeoutMs: 1000 },
      langfuse: { enabled: false },
    });
    expect(
      agentsEndpointSchema.parse({ linkedInstructions: { langfuse: { enabled: true } } })
        .linkedInstructions?.langfuse,
    ).toEqual({ enabled: true });
    for (const timeoutMs of [0, 99, 30_001, 1.5]) {
      expect(agentsEndpointSchema.safeParse({ linkedInstructions: { timeoutMs } }).success).toBe(
        false,
      );
    }
    for (const cacheTtlMs of [-1, 3_600_001, 1.5]) {
      expect(
        agentsEndpointSchema.safeParse({ linkedInstructions: { native: { cacheTtlMs } } }).success,
      ).toBe(false);
    }
    for (const cacheClearTimeoutMs of [0, 30_001, 1.5]) {
      expect(
        agentsEndpointSchema.safeParse({ linkedInstructions: { native: { cacheClearTimeoutMs } } })
          .success,
      ).toBe(false);
    }
  });
});

describe('ask user retained answers', () => {
  it('leaves the block unconfigured by default and accepts an operator budget', () => {
    expect(agentsEndpointSchema.parse({}).askUserQuestion).toBeUndefined();
    expect(
      agentsEndpointSchema.parse({
        askUserQuestion: { retainedAnswers: { enabled: false, maxTokens: 2048 } },
      }).askUserQuestion,
    ).toEqual({ retainedAnswers: { enabled: false, maxTokens: 2048 } });
    expect(DEFAULT_RETAINED_ANSWER_TOKENS).toBe(4096);
  });

  it('rejects a budget that is not a positive integer', () => {
    for (const maxTokens of [0, -1, 1.5, '2048']) {
      expect(
        agentsEndpointSchema.safeParse({ askUserQuestion: { retainedAnswers: { maxTokens } } })
          .success,
      ).toBe(false);
    }
  });
});

describe('skill learning configuration', () => {
  it('is off, with the planned limits, until an operator sets it', () => {
    expect(agentsEndpointSchema.parse({}).skills).toBeUndefined();
    expect(resolveSkillLearningConfig(undefined)).toEqual({
      enabled: false,
      maxMode: 'review',
      requireReviewForModelEdits: false,
      maxAutomaticEditsPerTurn: 2,
      maxAutomaticEditsPerSkillPerDay: 5,
      maxGrowthChars: 2000,
      trustedTools: [],
      revisions: { retentionDays: 90, maxPerSkill: 20 },
    });
  });

  it('keeps what the operator sets, defaults the rest, and takes no ceiling of off', () => {
    const { skills } = agentsEndpointSchema.parse({
      skills: {
        learning: {
          enabled: true,
          maxMode: 'review',
          trustedTools: ['internal_search'],
          revisions: { maxPerSkill: 5 },
        },
      },
    });
    expect(resolveSkillLearningConfig(skills?.learning)).toMatchObject({
      enabled: true,
      maxMode: 'review',
      maxAutomaticEditsPerTurn: 2,
      trustedTools: ['internal_search'],
      revisions: { retentionDays: 90, maxPerSkill: 5 },
    });
    expect(
      agentsEndpointSchema.safeParse({ skills: { learning: { maxMode: 'off' } } }).success,
    ).toBe(false);
  });
});

describe('passkey enrollment config', () => {
  it('ships a per-account cap a deployment can raise or lower', () => {
    expect(configSchema.parse({ version: '1.0' }).passkeys).toEqual({});
    expect(
      configSchema.parse({ version: '1.0', passkeys: { perUserMax: 5 } }).passkeys.perUserMax,
    ).toBe(5);
    /** A cap below one would brick enrollment; a fraction of a credential is nonsense. */
    expect(configSchema.safeParse({ version: '1.0', passkeys: { perUserMax: 0 } }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ version: '1.0', passkeys: { perUserMax: 1.5 } }).success).toBe(
      false,
    );
  });
});

describe('retained tool-count ceiling', () => {
  it('ships the exact-count budget a deployment can raise or lower', () => {
    /** The save path tokenizes a stopped turn's retained tool results to add an
     *  exact figure to the context gauge; this bounds that work. */
    expect(agentsEndpointSchema.parse({}).maxRetainedToolCountChars).toBe(
      DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
    );
    expect(
      agentsEndpointSchema.parse({ maxRetainedToolCountChars: 1_048_576 })
        .maxRetainedToolCountChars,
    ).toBe(1_048_576);
    /** Zero withholds the figure entirely; a fraction of a character is nonsense. */
    expect(
      agentsEndpointSchema.parse({ maxRetainedToolCountChars: 0 }).maxRetainedToolCountChars,
    ).toBe(0);
    expect(agentsEndpointSchema.safeParse({ maxRetainedToolCountChars: -1 }).success).toBe(false);
    expect(agentsEndpointSchema.safeParse({ maxRetainedToolCountChars: 1.5 }).success).toBe(false);
  });
});

describe('run-scoped subagent file sharing config', () => {
  it('preserves the opt-in default for existing configurations', () => {
    expect(agentsEndpointSchema.parse({}).fileSharing).toBeUndefined();
    expect(agentsEndpointSchema.parse({ fileSharing: {} }).fileSharing).toEqual({
      enabled: false,
      allowSiblingSharing: false,
      maxFiles: 100,
      maxPrivateBytes: 268_435_456,
      ttlMs: 3_600_000,
    });
    expect(modelSpecSubagentsSchema.parse({ enabled: true })).not.toHaveProperty('shareFiles');
  });

  it('retains explicit deployment and model-spec opt-ins through config parsing', () => {
    const result = configSchema.parse({
      version: '1.2.1',
      endpoints: {
        agents: {
          fileSharing: {
            enabled: true,
            allowSiblingSharing: true,
            maxFiles: 50,
            maxPrivateBytes: 16_777_216,
            ttlMs: 120_000,
          },
        },
      },
      modelSpecs: {
        list: [
          {
            name: 'file-team',
            label: 'File team',
            preset: { endpoint: EModelEndpoint.agents },
            subagents: { enabled: true, shareFiles: true },
          },
        ],
      },
    });
    expect(result.endpoints?.agents?.fileSharing).toEqual({
      enabled: true,
      allowSiblingSharing: true,
      maxFiles: 50,
      maxPrivateBytes: 16_777_216,
      ttlMs: 120_000,
    });
    expect(result.modelSpecs?.list[0].subagents?.shareFiles).toBe(true);
    expect(modelSpecSubagentsSchema.parse({ shareFiles: false }).shareFiles).toBe(false);
  });

  it.each([
    { maxFiles: 0 },
    { maxFiles: 1_001 },
    { maxFiles: 1.5 },
    { maxPrivateBytes: 0 },
    { maxPrivateBytes: 10_737_418_241 },
    { maxPrivateBytes: 1.5 },
    { ttlMs: 0 },
    { ttlMs: 86_400_001 },
    { ttlMs: 1.5 },
  ])('rejects invalid manifest limits: %j', (fileSharing) => {
    expect(agentsEndpointSchema.safeParse({ fileSharing }).success).toBe(false);
  });
});

describe('Chat Projects config', () => {
  it('defaults project limits and accepts operator overrides', () => {
    const defaults = configSchema.parse({ version: '1.2.1' });
    expect(defaults.projects).toEqual({
      maxFiles: 50,
      maxInstructionsLength: 16000,
      maxDescriptionLength: 1000,
      maxSharedProjects: 100,
    });

    const configured = configSchema.parse({
      version: '1.2.1',
      projects: {
        maxFiles: 75,
        maxInstructionsLength: 24000,
        maxDescriptionLength: 2000,
        maxSharedProjects: 200,
      },
    });
    expect(configured.projects).toEqual({
      maxFiles: 75,
      maxInstructionsLength: 24000,
      maxDescriptionLength: 2000,
      maxSharedProjects: 200,
    });
  });
});

describe('scheduled MCP preflight config', () => {
  it('bounds the separate readiness admission pool', () => {
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, admissionConcurrency: 100 } },
      }).success,
    ).toBe(true);
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, admissionConcurrency: 101 } },
      }).success,
    ).toBe(false);
  });

  it('caps per-admission connection concurrency', () => {
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpPreflightConcurrency: 10 } },
      }).success,
    ).toBe(true);
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpPreflightConcurrency: 11 } },
      }).success,
    ).toBe(false);
  });

  it('bounds the aggregate readiness timeout', () => {
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpPreflightTimeoutMs: 600000 } },
      }).success,
    ).toBe(true);
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpPreflightTimeoutMs: 600001 } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpPreflightTimeoutMs: 999 } },
      }).success,
    ).toBe(false);
  });
});

describe('isTwoFactorPolicyProvider', () => {
  it.each(['local', 'ldap', null, undefined])('includes provider %s', (provider) => {
    expect(isTwoFactorPolicyProvider(provider)).toBe(true);
  });

  it.each(['openid', 'google', 'saml'])('excludes federated provider %s', (provider) => {
    expect(isTwoFactorPolicyProvider(provider)).toBe(false);
  });
});

describe('excludedKeys', () => {
  it.each([
    '_id',
    'user',
    'conversationId',
    'agentEventBinding',
    'agentEventActor',
    'agentEventActorCleanup',
    'agentEventActorSuspension',
    'agentEventActorReconciliations',
    'lastResponseMessageId',
    '__v',
  ])('excludes system field "%s"', (field) => {
    expect(excludedKeys.has(field)).toBe(true);
  });

  it('does not exclude tenantId (plugin-level guard owns this)', () => {
    expect(excludedKeys.has('tenantId')).toBe(false);
  });
});

describe('bedrockEndpointSchema', () => {
  it('preserves guardrailConfig from configSchema parsing', () => {
    const guardrailConfig = {
      guardrailIdentifier: '${BEDROCK_GUARDRAIL_ID}',
      guardrailVersion: '${BEDROCK_GUARDRAIL_VERSION}',
      trace: 'enabled_full',
      streamProcessingMode: 'sync',
    };

    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        bedrock: {
          streamRate: 25,
          availableRegions: ['us-west-2'],
          guardrailConfig,
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.bedrock?.guardrailConfig).toEqual(guardrailConfig);
  });
});

describe('toolNameMaxLength', () => {
  it('is kept for every endpoint kind and rejects unreadably short limits', () => {
    const parse = (endpoints: Record<string, unknown>) =>
      configSchema.safeParse({ version: '1.0', endpoints });
    const limit = { toolNameMaxLength: 80 };

    const { data } = parse({ all: limit, openAI: limit, bedrock: limit });
    expect(data?.endpoints).toMatchObject({ all: limit, openAI: limit, bedrock: limit });
    const azure = { groups: [{ group: 'east', apiKey: 'key', models: { 'gpt-4o': true } }] };
    expect(azureEndpointSchema.safeParse({ ...azure, ...limit }).data).toMatchObject(limit);
    expect(parse({ all: { toolNameMaxLength: 8 } }).success).toBe(false);
  });
});

describe('Agent Management authentication config', () => {
  const binding = {
    clientId: 'machine-client',
    userId: '507f1f77bcf86cd799439011',
    tenantId: 'tenant-a',
  };

  it('accepts an enabled OIDC configuration with a client binding', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://issuer.example.com',
                audience: 'https://agents.example.com',
              },
              clients: [binding],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.managementApi?.auth?.clients).toEqual([
      { ...binding, enabled: true },
    ]);
  });

  it('accepts a provider-specific token subject in a client binding', () => {
    const subject = 'opaque-service-principal-subject';
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {},
              clients: [{ ...binding, subject }],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.endpoints?.agents?.managementApi?.auth?.clients[0].subject).toBe(subject);
  });

  it('accepts Cognito access-token validation', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://cognito-idp.us-west-2.amazonaws.com/us-west-2_example',
                tokenUse: 'access',
                requiredScopes: ['agents-api/manage'],
              },
              clients: [binding],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('leaves `any` token use to the remote API', () => {
    const oidc = {
      enabled: true,
      issuer: 'https://identity.example.com',
      audience: 'agents-api',
      tokenUse: 'any',
    };
    const parse = (agents: object) =>
      configSchema.safeParse({ version: '1.0', endpoints: { agents } });

    expect(parse({ managementApi: { auth: { oidc, clients: [binding] } } }).success).toBe(false);
    const remote = parse({ remoteApi: { auth: { oidc } } });
    expect(remote.data?.endpoints?.agents?.remoteApi?.auth?.oidc?.tokenUse).toBe('any');
    expect(parse({ remoteApi: { auth: { oidc: { ...oidc, tokenUse: 'id' } } } }).success).toBe(
      false,
    );
  });

  it('accepts audience-bound access-token validation without required scopes', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://issuer.example.com',
                audience: 'https://agents.example.com',
                tokenUse: 'access',
              },
              clients: [binding],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects audience-less access-token validation without required scopes', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://issuer.example.com',
                tokenUse: 'access',
              },
              clients: [binding],
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it.each(['agents-api/manage another-scope', 'agents-api/manage\tanother-scope'])(
    'rejects a required scope containing whitespace: %j',
    (requiredScope) => {
      const result = configSchema.safeParse({
        version: '1.0',
        endpoints: {
          agents: {
            managementApi: {
              auth: {
                oidc: {
                  enabled: true,
                  issuer: 'https://issuer.example.com',
                  tokenUse: 'access',
                  requiredScopes: [requiredScope],
                },
                clients: [binding],
              },
            },
          },
        },
      });

      expect(result.success).toBe(false);
    },
  );

  it('rejects enabled management auth without an audience or access-token validation', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://issuer.example.com',
              },
              clients: [binding],
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('normalizes binding User ObjectIds', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {},
              clients: [{ ...binding, userId: binding.userId.toUpperCase() }],
            },
          },
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.endpoints?.agents?.managementApi?.auth?.clients[0].userId).toBe(
      binding.userId,
    );
  });

  it('rejects enabled auth without a client binding', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {
                enabled: true,
                issuer: 'https://issuer.example.com',
                audience: 'https://agents.example.com',
              },
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it.each([
    ['duplicate client IDs', [binding, { ...binding, tenantId: 'tenant-b' }]],
    ['an invalid user ID', [{ ...binding, userId: 'not-an-object-id' }]],
    ['an invalid tenant ID', [{ ...binding, tenantId: '-tenant' }]],
    ['the system tenant', [{ ...binding, tenantId: '__SYSTEM__' }]],
    ['an empty token subject', [{ ...binding, subject: '  ' }]],
  ])('rejects %s', (_label, clients) => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          managementApi: {
            auth: {
              oidc: {},
              clients,
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects remote-execution scopes and unknown management auth fields', () => {
    const makeConfig = (auth: Record<string, unknown>) => ({
      version: '1.0',
      endpoints: { agents: { managementApi: { auth } } },
    });

    expect(
      configSchema.safeParse(
        makeConfig({
          oidc: { scope: 'remote_agent' },
          clients: [binding],
        }),
      ).success,
    ).toBe(false);
    expect(
      configSchema.safeParse(
        makeConfig({
          oidc: {},
          clients: [binding],
          apiKey: { enabled: true },
        }),
      ).success,
    ).toBe(false);
  });
});

describe('attached code environment user config schema', () => {
  it.each([1, 60_000, 300_000])(
    'accepts a foreground default of %i ms',
    (defaultCommandTimeoutMs) => {
      expect(
        codeEnvironmentUserConfigSchema.parse({ limits: { defaultCommandTimeoutMs } }),
      ).toEqual({
        limits: { defaultCommandTimeoutMs },
      });
    },
  );

  it.each([0, -1, 0.5, 300_001, NaN, Infinity])(
    'rejects an invalid foreground default of %s',
    (defaultCommandTimeoutMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { defaultCommandTimeoutMs } }).success,
      ).toBe(false);
    },
  );

  it.each([
    [{ maxReadImageBytes: 1, maxReadImageDimension: 200 }, true],
    [{ maxReadImageBytes: 10 * 1024 * 1024, maxReadImageDimension: 8000 }, true],
    [{ maxReadImageBytes: 0 }, false],
    [{ maxReadImageBytes: 10 * 1024 * 1024 + 1 }, false],
    [{ maxReadImageDimension: 199 }, false],
    [{ maxReadImageDimension: 8001 }, false],
  ])('checks the limits for pictures %j', (limits, accepted) => {
    expect(codeEnvironmentUserConfigSchema.safeParse({ limits }).success).toBe(accepted);
  });

  it.each([1, 200, 500])('accepts a default read window of %i lines', (defaultReadFileLines) => {
    expect(codeEnvironmentUserConfigSchema.parse({ limits: { defaultReadFileLines } })).toEqual({
      limits: { defaultReadFileLines },
    });
  });

  it.each([0, -1, 0.5, 501, NaN, Infinity])(
    'rejects an invalid default read window of %s',
    (defaultReadFileLines) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { defaultReadFileLines } }).success,
      ).toBe(false);
    },
  );

  it('keeps defaults optional and accepts a foreground default above the configured ceiling for runtime clamping', () => {
    expect(codeEnvironmentUserConfigSchema.parse({})).toEqual({});
    expect(codeEnvironmentUserConfigSchema.parse({ limits: {} })).toEqual({ limits: {} });
    expect(
      codeEnvironmentUserConfigSchema.parse({
        limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 5_000 },
      }),
    ).toEqual({
      limits: { defaultCommandTimeoutMs: 60_000, maxCommandTimeoutMs: 5_000 },
    });
  });

  it.each([0, 1200, 300000])(
    'preserves an admission budget of %i milliseconds',
    (maxQueueWaitMs) => {
      expect(codeEnvironmentUserConfigSchema.parse({ limits: { maxQueueWaitMs } })).toEqual({
        limits: { maxQueueWaitMs },
      });
    },
  );

  it.each([-1, 0.5, 300001, NaN, Infinity])(
    'rejects an invalid admission budget of %s',
    (maxQueueWaitMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { maxQueueWaitMs } }).success,
      ).toBe(false);
    },
  );

  it.each([60_000, 125_000, 610_000])(
    'accepts a bounded %i ms workspace HTTP limit',
    (maxRequestTimeoutMs) => {
      expect(codeEnvironmentUserConfigSchema.parse({ limits: { maxRequestTimeoutMs } })).toEqual({
        limits: { maxRequestTimeoutMs },
      });
    },
  );

  it.each([0, -1, 0.5, 610_001, NaN, Infinity])(
    'rejects an invalid workspace HTTP limit of %s',
    (maxRequestTimeoutMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { maxRequestTimeoutMs } }).success,
      ).toBe(false);
    },
  );

  it('accepts an explicit tolerant-matching opt-in and nothing else under edits', () => {
    expect(codeEnvironmentUserConfigSchema.parse({ edits: { tolerantMatching: true } })).toEqual({
      edits: { tolerantMatching: true },
    });
    expect(codeEnvironmentUserConfigSchema.parse({})).toEqual({});
    expect(
      codeEnvironmentUserConfigSchema.safeParse({ edits: { tolerantMatching: 'yes' } }).success,
    ).toBe(false);
    expect(codeEnvironmentUserConfigSchema.safeParse({ edits: { fuzzy: true } }).success).toBe(
      false,
    );
  });

  it('keeps an omitted admission budget backward compatible', () => {
    expect(codeEnvironmentUserConfigSchema.parse({ limits: {} })).toEqual({ limits: {} });
  });

  it.each([1_000, 15_000, CODE_ENVIRONMENT_ADMISSION_MAX_MS])(
    'accepts a bounded %i ms command admission allowance',
    (minCommandAdmissionMs) => {
      expect(codeEnvironmentUserConfigSchema.parse({ limits: { minCommandAdmissionMs } })).toEqual({
        limits: { minCommandAdmissionMs },
      });
    },
  );

  it.each([0, -1, 0.5, 999, CODE_ENVIRONMENT_ADMISSION_MAX_MS + 1, NaN, Infinity])(
    'rejects an invalid command admission allowance of %s',
    (minCommandAdmissionMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { minCommandAdmissionMs } }).success,
      ).toBe(false);
    },
  );

  it.each([20_001, 90_000])(
    'preserves omission of the command admission allowance with a fitting %i ms budget',
    (maxRequestTimeoutMs) => {
      expect(codeEnvironmentUserConfigSchema.parse({ limits: { maxRequestTimeoutMs } })).toEqual({
        limits: { maxRequestTimeoutMs },
      });
    },
  );

  it.each([5_000, 10_002, 15_000, 20_000])(
    'rejects an undersized %i ms request budget with the default command reserve',
    (maxRequestTimeoutMs) => {
      const parsed = codeEnvironmentUserConfigSchema.safeParse({ limits: { maxRequestTimeoutMs } });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ['limits', 'maxRequestTimeoutMs'] }),
          ]),
        );
      }
    },
  );

  it.each([
    { maxRequestTimeoutMs: 90_000, minCommandAdmissionMs: 79_999 },
    { maxRequestTimeoutMs: 11_001, minCommandAdmissionMs: 1_000 },
    { maxRequestTimeoutMs: 610_000, minCommandAdmissionMs: 300_000 },
  ])('accepts an admission reserve with execution time left: %j', (limits) => {
    expect(codeEnvironmentUserConfigSchema.parse({ limits })).toEqual({ limits });
  });

  it.each([
    { maxRequestTimeoutMs: 90_000, minCommandAdmissionMs: 80_000 },
    { maxRequestTimeoutMs: 90_000, minCommandAdmissionMs: 100_000 },
    { maxRequestTimeoutMs: 11_000, minCommandAdmissionMs: 1_000 },
  ])('rejects a command reserve that cannot fit inside its request budget: %j', (limits) => {
    const parsed = codeEnvironmentUserConfigSchema.safeParse({ limits });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ['limits', 'minCommandAdmissionMs'] }),
        ]),
      );
    }
  });

  it.each([
    [Infinity, 10_000],
    [20_000, 10_000],
    [40_000, 10_000],
    [125_000, 31_250],
    [240_000, 60_000],
    [330_000, 60_000],
  ])('derives an omitted admission reserve from a %s ms budget as %i ms', (budgetMs, expected) => {
    expect(resolveCommandAdmissionMs(budgetMs)).toBe(expected);
  });

  it('keeps an explicit admission reserve regardless of the budget', () => {
    expect(resolveCommandAdmissionMs(240_000, 10_000)).toBe(10_000);
    expect(resolveCommandAdmissionMs(30_000, 15_000)).toBe(15_000);
  });

  it.each([20_001, 30_000, 40_001, 70_000, 125_000, 240_000, 610_000])(
    'never rejects a %i ms run budget that the former fixed reserve accepted',
    (maxRunTimeoutMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { maxRunTimeoutMs } }).success,
      ).toBe(true);
    },
  );

  it('allows a command reserve without a request budget (the legacy per-attempt path)', () => {
    expect(
      codeEnvironmentUserConfigSchema.parse({ limits: { minCommandAdmissionMs: 300_000 } }),
    ).toEqual({ limits: { minCommandAdmissionMs: 300_000 } });
  });

  it.each([
    { maxRequestTimeoutMs: 90_000, minCommandAdmissionMs: 100_000 },
    { maxRequestTimeoutMs: 15_000 },
  ])('rejects an impossible command reserve in the top-level deployment config: %j', (limits) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: {
          agents: {
            statefulCodeSessions: {
              allowedEnvironments: ['user'],
              environments: [
                {
                  id: 'personal-vm',
                  name: 'Personal VM',
                  type: 'attached',
                  baseURL: 'https://code.example.com/v1',
                  configSchema: { limits },
                },
              ],
            },
          },
        },
      }).success,
    ).toBe(false);
  });

  it('accepts typed permission controls exposed by the administrator', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            environments: [
              {
                id: 'personal-vm',
                name: 'Personal VM',
                type: 'attached',
                baseURL: 'https://code.example.com/v1',
                default: true,
                configSchema: {
                  permissions: {
                    fileWrite: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
                    commandExecution: { allowed: ['ask', 'deny'], default: 'ask' },
                  },
                  limits: {
                    maxCommandTimeoutMs: 120000,
                    maxRequestTimeoutMs: 125_000,
                    minCommandAdmissionMs: 15_000,
                  },
                },
              },
            ],
          },
        },
      },
    });

    if (!result.success) {
      throw new Error(result.error.toString());
    }
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      endpoints: {
        agents: {
          statefulCodeSessions: {
            environments: [
              {
                configSchema: {
                  limits: { maxRequestTimeoutMs: 125_000, minCommandAdmissionMs: 15_000 },
                },
              },
            ],
          },
        },
      },
    });
  });

  it('keeps checkout selection disabled by default without creating workspace policy', () => {
    expect(codeEnvironmentUserConfigSchema.parse({})).not.toHaveProperty('workspaces');
    expect(codeEnvironmentUserConfigSchema.parse({ workspaces: {} }).workspaces).toEqual({
      allowCheckoutSelection: false,
    });
  });

  it.each([
    [{ linkedWorktrees: true }, true],
    [{ allowCheckoutSelection: true }, true],
    [{ allowCheckoutSelection: false }, true],
    [{ allowCheckoutSelection: 'yes' }, false],
    [{ linkedWorktrees: 'yes' }, false],
    [{ linkedWorktrees: true, subdirectories: true }, false],
    [{ detachedCommands: true }, true],
    [{ detachedCommands: false }, true],
    [{ detachedCommands: 'yes' }, false],
  ])('validates the workspace toggles %p', (workspaces, valid) => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            environments: [
              {
                id: 'personal-vm',
                name: 'Personal VM',
                type: 'attached',
                baseURL: 'https://code.example.com/v1',
                default: true,
                configSchema: { workspaces },
              },
            ],
          },
        },
      },
    });

    expect(result.success).toBe(valid);
  });

  it('rejects an attached command timeout above the protocol hard cap', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            environments: [
              {
                id: 'personal-vm',
                name: 'Personal VM',
                type: 'attached',
                baseURL: 'https://code.example.com/v1',
                configSchema: { limits: { maxCommandTimeoutMs: 300001 } },
              },
            ],
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects a permission default the administrator did not expose', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            environments: [
              {
                id: 'personal-vm',
                name: 'Personal VM',
                type: 'attached',
                baseURL: 'https://code.example.com/v1',
                default: true,
                configSchema: {
                  permissions: {
                    commandExecution: { allowed: ['ask', 'deny'], default: 'allow' },
                  },
                },
              },
            ],
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });
});

describe('agent pull request config', () => {
  const parse = (pullRequests?: unknown) =>
    configSchema.safeParse({ version: '1.0', endpoints: { agents: { pullRequests } } });

  it('is absent when not configured, and has no switch of its own until one is set', () => {
    const absent = configSchema.parse({ version: '1.0', endpoints: { agents: {} } });
    expect(absent.endpoints?.agents?.pullRequests).toBeUndefined();
    const empty = configSchema.parse({
      version: '1.0',
      endpoints: { agents: { pullRequests: {} } },
    });
    expect(empty.endpoints?.agents?.pullRequests).toEqual({
      cacheTtlSeconds: 30,
      requestTimeoutSeconds: 10,
      lookupTimeoutSeconds: 30,
      maxCheckRunPages: 10,
      maxCandidatePullRequests: 10,
      maxCandidatePages: 1,
      maxHeadComparisons: 3,
      cacheMaxEntries: 500,
      cacheMaxCredentials: 256,
      maxConcurrentLookups: 4,
      batchTimeoutSeconds: 20,
      sharedCache: false,
      sharedCacheTimeoutMs: 250,
      sharedCacheSlots: 65_536,
    });
  });

  it('shares the cache between replicas only when asked to, and only as a boolean', () => {
    expect(parse({ sharedCache: true }).success).toBe(true);
    expect(parse({ sharedCache: false }).success).toBe(true);
    expect(parse({ sharedCache: 'true' }).success).toBe(false);
  });

  const enabled = {
    enabled: true,
    token: '${GITHUB_PULL_REQUEST_TOKEN}',
    allowedRepositories: ['LibreChat-AI/LibreChat'],
  };

  it('accepts an enabled block with a token reference and an allowed repository', () => {
    expect(parse(enabled).success).toBe(true);
  });

  it("needs no token reference, so the deployment's own GitHub token can be used", () => {
    expect(parse({ ...enabled, token: undefined }).success).toBe(true);
    expect(parse({ allowAllRepositories: true }).success).toBe(true);
  });

  it('accepts the opt-in to every repository, and nothing but a boolean for it', () => {
    expect(parse({ allowAllRepositories: true }).success).toBe(true);
    expect(parse({ allowAllRepositories: false }).success).toBe(true);
    expect(parse({ allowAllRepositories: 'yes' }).success).toBe(false);
  });

  it('can be switched off explicitly', () => {
    expect(parse({ enabled: false }).success).toBe(true);
  });

  it.each(['LibreChat-AI/*', 'o/r', 'My.Org/my_repo-2'])('accepts the repository %s', (repo) => {
    expect(parse({ ...enabled, allowedRepositories: [repo] }).success).toBe(true);
  });

  it.each(['g/sub/r', 'g/sub/*', 'a/b/c/d'])('accepts the nested group path %s', (repo) => {
    expect(parse({ ...enabled, allowedRepositories: [repo] }).success).toBe(true);
  });

  it.each(['github', 'gitlab', 'bitbucket'])('accepts the provider %s', (provider) => {
    expect(parse({ ...enabled, provider }).success).toBe(true);
  });

  it('accepts an OAuth app given by environment references', () => {
    const oauth = { clientId: '${GH_CLIENT_ID}', clientSecret: '${GH_CLIENT_SECRET}' };
    expect(parse({ ...enabled, oauth }).success).toBe(true);
    expect(parse({ ...enabled, oauth: { ...oauth, scope: 'read_api read_user' } }).success).toBe(
      true,
    );
  });

  it.each([
    ['a literal secret', { clientId: '${ID}', clientSecret: 'shhh' }],
    ['a missing secret', { clientId: '${ID}' }],
    ['a scope with odd characters', { clientId: '${ID}', clientSecret: '${S}', scope: 'a;b' }],
  ])('rejects an OAuth app with %s', (_label, oauth) => {
    expect(parse({ ...enabled, oauth }).success).toBe(false);
  });

  it('rejects a provider it does not know', () => {
    expect(parse({ ...enabled, provider: 'gitea' }).success).toBe(false);
  });

  it.each(['*/*', '*', 'owner', 'g/*/r', '../x', 'o/..', 'g/../r', 'a b/c', 'o/*x', 'o//r', ''])(
    'rejects %p as an allowed repository',
    (repo) => {
      expect(parse({ ...enabled, allowedRepositories: [repo] }).success).toBe(false);
    },
  );

  it.each([
    'github.com',
    'github.example.com',
    'acme.ghe.com',
    'GHE.Example.com',
    'ghe.local:8443',
  ])('accepts %s as the GitHub host', (host) => {
    expect(parse({ ...enabled, host }).success).toBe(true);
  });

  it.each([
    'https://github.example.com',
    'github.example.com/api/v3',
    'user@github.example.com',
    '-github.com',
    'github.com.',
    'ghe.local:0',
    'ghe.local:65536',
    '',
  ])('rejects %p as the GitHub host', (host) => {
    expect(parse({ ...enabled, host }).success).toBe(false);
  });

  it.each(['ghp_abcdef', '${bad name}', '$GITHUB_TOKEN', '${}'])(
    'rejects %s as a token because only a reference is allowed',
    (token) => {
      expect(parse({ ...enabled, token }).success).toBe(false);
    },
  );

  it.each([
    ['requestTimeoutSeconds', 0],
    ['requestTimeoutSeconds', 61],
    ['lookupTimeoutSeconds', 0],
    ['lookupTimeoutSeconds', 121],
    ['maxCheckRunPages', 0],
    ['maxCheckRunPages', 51],
    ['maxCheckRunPages', 1.5],
    ['maxCandidatePullRequests', 0],
    ['maxCandidatePullRequests', 101],
    ['maxCandidatePages', 0],
    ['maxCandidatePages', 11],
    ['maxHeadComparisons', -1],
    ['maxHeadComparisons', 21],
    ['maxHeadComparisons', 1.5],
    ['cacheMaxEntries', 9],
    ['cacheMaxEntries', 100_001],
    ['cacheMaxEntries', 1.5],
    ['cacheMaxCredentials', 0],
    ['cacheMaxCredentials', 10_001],
    ['cacheMaxCredentials', 1.5],
    ['maxConcurrentLookups', 0],
    ['maxConcurrentLookups', 17],
    ['maxConcurrentLookups', 1.5],
    ['batchTimeoutSeconds', 0],
    ['batchTimeoutSeconds', 121],
    ['batchTimeoutSeconds', 1.5],
    ['sharedCacheTimeoutMs', 9],
    ['sharedCacheTimeoutMs', 5001],
    ['sharedCacheTimeoutMs', 1.5],
    ['sharedCacheSlots', 63],
    ['sharedCacheSlots', 1_000_001],
    ['sharedCacheSlots', 1.5],
  ])('rejects %s of %s', (field, value) => {
    expect(parse({ [field]: value }).success).toBe(false);
  });

  it('accepts the documented bounds', () => {
    expect(
      parse({
        requestTimeoutSeconds: 60,
        lookupTimeoutSeconds: 120,
        maxCheckRunPages: 50,
        maxCandidatePullRequests: 100,
        maxCandidatePages: 10,
        maxHeadComparisons: 20,
        cacheMaxEntries: 100_000,
        maxConcurrentLookups: 16,
        batchTimeoutSeconds: 120,
        sharedCacheTimeoutMs: 5000,
      }).success,
    ).toBe(true);
    expect(parse({ maxHeadComparisons: 0 }).success).toBe(true);
    expect(parse({ sharedCacheTimeoutMs: 10 }).success).toBe(true);
    expect(parse({ sharedCacheSlots: 64 }).success).toBe(true);
    expect(parse({ sharedCacheSlots: 1_000_000 }).success).toBe(true);
  });

  it.each([4, 3601, 1.5])('rejects a cache lifetime of %s seconds', (cacheTtlSeconds) => {
    expect(parse({ cacheTtlSeconds }).success).toBe(false);
  });
});

describe('agent events config', () => {
  const github = {
    appId: '${GITHUB_APP_ID}',
    privateKey: '${GITHUB_APP_PRIVATE_KEY}',
    webhookSecret: '${GITHUB_APP_WEBHOOK_SECRET}',
  };
  const parse = (events?: unknown) =>
    configSchema.safeParse({ version: '1.0', endpoints: { agents: { events } } });

  it('is absent unless configured and off unless enabled', () => {
    const absent = configSchema.parse({ version: '1.0', endpoints: { agents: {} } });
    expect(absent.endpoints?.agents?.events).toBeUndefined();
    const empty = configSchema.parse({ version: '1.0', endpoints: { agents: { events: {} } } });
    expect(empty.endpoints?.agents?.events).toEqual({ enabled: false });
  });

  it('keeps what an operator sets and leaves unset bounds to the reader', () => {
    const parsed = parse({
      enabled: true,
      limits: { excerpt: 500 },
      github: { ...github, host: 'github.example.com', requestTimeoutSeconds: 5 },
    });
    expect(parsed.success && parsed.data.endpoints?.agents?.events).toEqual({
      enabled: true,
      limits: { excerpt: 500 },
      github: { ...github, host: 'github.example.com', requestTimeoutSeconds: 5 },
    });
  });

  it.each(['appId', 'privateKey', 'webhookSecret'] as const)(
    'takes %s as an environment variable reference, never a value',
    (field) => {
      expect(parse({ github: { ...github, [field]: 'a-literal-value' } }).success).toBe(false);
      expect(parse({ github: { ...github, [field]: '${lower_Case_1}' } }).success).toBe(true);
      const { [field]: _omitted, ...rest } = github;
      expect(parse({ github: rest }).success).toBe(false);
    },
  );

  it("keeps a Linear application's block, with every reference an environment variable", () => {
    const linear = {
      webhookSecret: '${LINEAR_WEBHOOK_SECRET}',
      clientId: '${LINEAR_CLIENT_ID}',
      clientSecret: '${LINEAR_CLIENT_SECRET}',
      toleranceSeconds: 90,
      requestTimeoutSeconds: 5,
      pausedWorkspaces: 500,
      accessTtlSeconds: 0,
    };
    const parsed = parse({ enabled: true, linear });
    expect(parsed.success && parsed.data.endpoints?.agents?.events?.linear).toEqual(linear);
    expect(parse({ linear: { webhookSecret: '${LINEAR_WEBHOOK_SECRET}' } }).success).toBe(true);
  });

  it.each([
    [4, false],
    [5, true],
    [180, true],
    [181, false],
    [7.5, false],
  ])('takes a token renewal interval of %s minutes: %s', (intervalMinutes, ok) => {
    expect(parse({ renew: { intervalMinutes } }).success).toBe(ok);
  });

  it.each([
    [0, false],
    [1, true],
    [1000, true],
    [1001, false],
    [2.5, false],
  ])('takes %s token renewals per pass: %s', (maxPerPass, ok) => {
    expect(parse({ renew: { maxPerPass } }).success).toBe(ok);
  });

  it.each([
    ['no signing secret', {}],
    ['a literal signing secret', { webhookSecret: 'a-literal-value' }],
    ['a literal client secret', { webhookSecret: '${S}', clientSecret: 'a-literal-value' }],
    ['a tolerance under five seconds', { webhookSecret: '${S}', toleranceSeconds: 4 }],
    ['a tolerance over six hours', { webhookSecret: '${S}', toleranceSeconds: 21_601 }],
    ['a fractional tolerance', { webhookSecret: '${S}', toleranceSeconds: 1.5 }],
    ['a request timeout of zero', { webhookSecret: '${S}', requestTimeoutSeconds: 0 }],
    ['a request timeout over a minute', { webhookSecret: '${S}', requestTimeoutSeconds: 61 }],
    ['fewer than 100 paused workspaces', { webhookSecret: '${S}', pausedWorkspaces: 99 }],
    ['over a million paused workspaces', { webhookSecret: '${S}', pausedWorkspaces: 1_000_001 }],
    ['a fractional paused workspace bound', { webhookSecret: '${S}', pausedWorkspaces: 100.5 }],
    ['a negative member answer lifetime', { webhookSecret: '${S}', accessTtlSeconds: -1 }],
    ['a member answer lifetime over an hour', { webhookSecret: '${S}', accessTtlSeconds: 3601 }],
    ['a fractional member answer lifetime', { webhookSecret: '${S}', accessTtlSeconds: 1.5 }],
  ])('rejects a Linear block with %s', (_case, linear) => {
    expect(parse({ linear }).success).toBe(false);
  });

  it.each([
    ['a URL as the host', { github: { ...github, host: 'https://github.example.com' } }],
    ['a host with a path', { github: { ...github, host: 'github.example.com/api' } }],
    ['a request timeout of zero', { github: { ...github, requestTimeoutSeconds: 0 } }],
    ['a request timeout over a minute', { github: { ...github, requestTimeoutSeconds: 61 } }],
    ['a negative access lifetime', { github: { ...github, accessTtlSeconds: -1 } }],
    ['an access lifetime over an hour', { github: { ...github, accessTtlSeconds: 3601 } }],
    ['a fractional access lifetime', { github: { ...github, accessTtlSeconds: 1.5 } }],
    ['an excerpt under 16 characters', { limits: { excerpt: 15 } }],
    ['an excerpt over 65,536 characters', { limits: { excerpt: 65_537 } }],
    ['a fractional excerpt', { limits: { excerpt: 100.5 } }],
    ['a Linear session prompt under 16 characters', { limits: { linearSessionPrompt: 15 } }],
    ['a Linear session prompt over 65,536 characters', { limits: { linearSessionPrompt: 65_537 } }],
    ['a fractional Linear session prompt limit', { limits: { linearSessionPrompt: 100.5 } }],
    ['a fan-out of zero', { limits: { fanout: 0 } }],
    ['a fan-out over 100', { limits: { fanout: 101 } }],
    ['a switch that is not a boolean', { enabled: 'yes' }],
    ['a body limit under 64 KiB', { maxBodyBytes: 65_535 }],
    ['a body limit over 25 MiB', { maxBodyBytes: 26_214_401 }],
    ['a fractional body limit', { maxBodyBytes: 100_000.5 }],
    ['a history request of no runs', { runs: { listed: 0 } }],
    ['a history request of over 100 runs', { runs: { listed: 101 } }],
    ['a fractional history request', { runs: { listed: 2.5 } }],
    ['a history request that is not a number', { runs: { listed: '20' } }],
    ['a redelivery switch that is not a boolean', { redeliver: { enabled: 'no' } }],
    ['a redelivery interval under five minutes', { redeliver: { intervalMinutes: 4 } }],
    ['a redelivery interval over a day', { redeliver: { intervalMinutes: 1441 } }],
    ['a redelivery lookback of zero', { redeliver: { lookbackHours: 0 } }],
    ['a redelivery lookback over seven days', { redeliver: { lookbackHours: 169 } }],
    ['no redeliveries a pass', { redeliver: { maxPerPass: 0 } }],
    ['over 1000 redeliveries a pass', { redeliver: { maxPerPass: 1001 } }],
    ['no redelivery attempts', { redeliver: { maxAttempts: 0 } }],
    ['over ten redelivery attempts', { redeliver: { maxAttempts: 11 } }],
    ['a fractional redelivery interval', { redeliver: { intervalMinutes: 7.5 } }],
    ['no webhook tolerance', { webhook: { toleranceSeconds: 0 } }],
    ['a webhook tolerance over an hour', { webhook: { toleranceSeconds: 3601 } }],
    ['a webhook body under 1 KiB', { webhook: { maxBodyBytes: 1023 } }],
    ['a webhook body over 25 MiB', { webhook: { maxBodyBytes: 26_214_401 } }],
    ['a negative number of webhook sources', { webhook: { maxSources: -1 } }],
    ['over 1000 webhook sources', { webhook: { maxSources: 1001 } }],
  ])('rejects %s', (_name, events) => {
    expect(parse(events).success).toBe(false);
  });

  it.each([
    ['the smallest bounds', { limits: { excerpt: 16, fanout: 1 } }],
    ['the largest bounds', { limits: { excerpt: 65_536, fanout: 100 } }],
    ['the longest request timeout', { github: { ...github, requestTimeoutSeconds: 60 } }],
    ['no reuse of access answers', { github: { ...github, accessTtlSeconds: 0 } }],
    ['the longest access lifetime', { github: { ...github, accessTtlSeconds: 3600 } }],
    ['the smallest body limit', { maxBodyBytes: 65_536 }],
    ['the largest body limit', { maxBodyBytes: 26_214_400 }],
    ['the smallest history request', { runs: { listed: 1 } }],
    ['the largest history request', { runs: { listed: 100 } }],
    ['redelivery turned off', { redeliver: { enabled: false } }],
    [
      'the smallest redelivery bounds',
      { redeliver: { intervalMinutes: 5, lookbackHours: 1, maxPerPass: 1, maxAttempts: 1 } },
    ],
    [
      'the largest redelivery bounds',
      {
        redeliver: { intervalMinutes: 1440, lookbackHours: 168, maxPerPass: 1000, maxAttempts: 10 },
      },
    ],
    ['the smallest webhook bounds', { webhook: { toleranceSeconds: 1, maxBodyBytes: 1024 } }],
    [
      'the largest webhook bounds',
      { webhook: { toleranceSeconds: 3600, maxBodyBytes: 26_214_400, maxSources: 1000 } },
    ],
    ['no webhook sources at all', { webhook: { maxSources: 0 } }],
  ])('accepts %s', (_name, events) => {
    expect(parse(events).success).toBe(true);
  });

  it.each([16, 65_536])(
    'keeps a Linear session prompt limit of %s characters',
    (linearSessionPrompt) => {
      const result = parse({ limits: { linearSessionPrompt } });
      expect(result.success && result.data.endpoints?.agents?.events?.limits).toEqual({
        linearSessionPrompt,
      });
    },
  );

  it('keeps the most runs a history request may ask for, and none where it is unset', () => {
    const set = parse({ enabled: true, runs: { listed: 50 } });
    expect(set.success && set.data.endpoints?.agents?.events?.runs).toEqual({ listed: 50 });
    const unset = parse({ enabled: true, runs: { perHour: 5 } });
    expect(unset.success && unset.data.endpoints?.agents?.events?.runs).toEqual({ perHour: 5 });
  });

  it('leaves redelivery unset, for the reader to default, unless the operator sets it', () => {
    const unset = parse({ enabled: true, github });
    expect(unset.success && unset.data.endpoints?.agents?.events?.redeliver).toBeUndefined();
    const set = parse({ enabled: true, github, redeliver: { lookbackHours: 24 } });
    expect(set.success && set.data.endpoints?.agents?.events?.redeliver).toEqual({
      lookbackHours: 24,
    });
  });

  it('leaves the webhook bounds unset, for the reader to default, unless the operator sets them', () => {
    const unset = parse({ enabled: true });
    expect(unset.success && unset.data.endpoints?.agents?.events?.webhook).toBeUndefined();
    const set = parse({ enabled: true, webhook: { toleranceSeconds: 60 } });
    expect(set.success && set.data.endpoints?.agents?.events?.webhook).toEqual({
      toleranceSeconds: 60,
    });
  });

  it('keeps no secret under the webhook block: a source holds its own', () => {
    const set = parse({ enabled: true, webhook: { secret: 'whsec_abc', maxSources: 2 } });
    expect(set.success && set.data.endpoints?.agents?.events?.webhook).toEqual({ maxSources: 2 });
  });

  it('is set in librechat.yaml only', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['endpoints.agents.events']).toBe('operator');
  });
});

describe('agent background completion batch config', () => {
  it.each([
    [0, true],
    [30_000, true],
    [-1, false],
    [30_001, false],
    [1.5, false],
  ])('validates a completion settle window of %i ms', (completionSettleMs, valid) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { completionSettleMs } } },
      }).success,
    ).toBe(valid);
  });

  it('defaults and bounds automatic completion coalescing', () => {
    const defaults = configSchema.parse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: {} } },
    });
    expect(defaults.endpoints?.agents?.backgroundTasks?.completionResultBatchSize).toBe(8);
    expect(defaults.endpoints?.agents?.backgroundTasks?.completionReceiptBatching).toBe(true);
    expect(
      configSchema.parse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { completionReceiptBatching: false } } },
      }).endpoints?.agents?.backgroundTasks?.completionReceiptBatching,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { completionReceiptBatching: 'false' } } },
      }).success,
    ).toBe(false);

    for (const completionResultBatchSize of [0, 17, 1.5]) {
      expect(
        configSchema.safeParse({
          version: '1.0',
          endpoints: { agents: { backgroundTasks: { completionResultBatchSize } } },
        }).success,
      ).toBe(false);
    }
  });
});

it('bounds the configurable background completion append traversal', () => {
  for (const [completionAppendMaxTurns, success] of [
    [1, true],
    [32, true],
    [0, false],
    [33, false],
    [1.5, false],
  ] as const) {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { completionAppendMaxTurns } } },
      }).success,
    ).toBe(success);
  }
});

describe('agent event runtime config', () => {
  it('defaults and bounds durable-worker idle polling intervals', () => {
    const parsed = configSchema.parse({
      version: '1.0',
      endpoints: { agents: { eventDriven: { idlePolling: {} } } },
    });
    expect(parsed.endpoints?.agents?.eventDriven?.idlePolling).toEqual({
      deliveryMaxIntervalMs: 15_000,
      queuedTurnMaxIntervalMs: 120_000,
      maintenanceMaxIntervalMs: 120_000,
      completionWaitMaxIntervalMs: 60_000,
    });
    for (const [key, value] of [
      ['deliveryMaxIntervalMs', 0],
      ['queuedTurnMaxIntervalMs', 29_999],
      ['maintenanceMaxIntervalMs', 300_001],
      ['maintenanceMaxIntervalMs', 30_000.5],
      ['completionWaitMaxIntervalMs', 4_999],
      ['completionWaitMaxIntervalMs', 300_001],
    ] as const) {
      expect(
        configSchema.safeParse({
          version: '1.0',
          endpoints: { agents: { eventDriven: { idlePolling: { [key]: value } } } },
        }).success,
      ).toBe(false);
    }
  });

  it('accepts the routing choice and ignores removed rollout fields', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          eventDriven: {
            childTurns: true,
            completionWakeups: false,
            coalescing: true,
            actorMailbox: true,
            checkpointForks: true,
            durableReceipts: true,
            selfUrl: 'https://triggers.internal',
          },
        },
      },
      rateLimits: {
        agentEvents: { userMax: 80, userWindowInMinutes: 2 },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.eventDriven).toEqual({
      selfUrl: 'https://triggers.internal',
    });
    expect(result.data.rateLimits?.agentEvents).toEqual({
      userMax: 80,
      userWindowInMinutes: 2,
    });
  });

  it('accepts a configured prompt resolve rate limit', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      rateLimits: {
        promptResolve: { userMax: 30, userWindowInMinutes: 2 },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.rateLimits?.promptResolve).toEqual({
      userMax: 30,
      userWindowInMinutes: 2,
    });
  });

  it('does not let removed checkpoint fields control memory-checkpointer validation', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: {
        agents: {
          eventDriven: { checkpointForks: true },
          checkpointer: { type: 'memory' },
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.eventDriven).toEqual({});
    expect(result.data.endpoints?.agents?.checkpointer).toEqual({ type: 'memory' });
  });
});

describe('agent background task config', () => {
  it('enables completion wakeups by default when the policy block is present', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: {} } },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.backgroundTasks).toEqual({
      completionSettleMs: 10_000,
      completionResultBatchSize: 8,
      completionReceiptBatching: true,
      completionWakeups: true,
      completionResultMaxChars: 24 * 1024,
      ordinaryToolCancellation: false,
      shutdownInterruptGraceMs: 5_000,
      maxWaitMs: 300_000,
      runEndWaitMs: 600_000,
    });
  });

  it('accepts an administrator poll-only policy', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: { completionWakeups: false } } },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.backgroundTasks).toEqual({
      completionSettleMs: 10_000,
      completionResultBatchSize: 8,
      completionReceiptBatching: true,
      completionWakeups: false,
      completionResultMaxChars: 24 * 1024,
      ordinaryToolCancellation: false,
      shutdownInterruptGraceMs: 5_000,
      maxWaitMs: 300_000,
      runEndWaitMs: 600_000,
    });
  });

  it('accepts administrator-enabled ordinary tool cancellation', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: { ordinaryToolCancellation: true } } },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.endpoints?.agents?.backgroundTasks).toEqual({
      completionSettleMs: 10_000,
      completionResultBatchSize: 8,
      completionReceiptBatching: true,
      completionWakeups: true,
      completionResultMaxChars: 24 * 1024,
      ordinaryToolCancellation: true,
      shutdownInterruptGraceMs: 5_000,
      maxWaitMs: 300_000,
      runEndWaitMs: 600_000,
    });
  });

  it('accepts a bounded shutdown interrupt grace', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: { shutdownInterruptGraceMs: 0 } } },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.endpoints?.agents?.backgroundTasks?.shutdownInterruptGraceMs).toBe(0);
    }
  });

  it.each([-1, 60_001, 1.5])('rejects an unsafe shutdown interrupt grace: %s', (graceMs) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { shutdownInterruptGraceMs: graceMs } } },
      }).success,
    ).toBe(false);
  });

  it('accepts a bounded background wait, including zero to disable it', () => {
    for (const maxWaitMs of [0, 120_000, 300_000]) {
      const result = configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { maxWaitMs } } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.endpoints?.agents?.backgroundTasks?.maxWaitMs).toBe(maxWaitMs);
      }
    }
  });

  it.each([-1, 300_001, 1.5])('rejects an unsafe background wait: %s', (maxWaitMs) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { maxWaitMs } } },
      }).success,
    ).toBe(false);
  });

  const parseRunEnd = (runEndWaitMs: number) =>
    configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: { runEndWaitMs } } },
    });

  it.each([0, 1_800_000])('accepts a bounded wait at the end of a run: %s', (runEndWaitMs) => {
    const { data } = parseRunEnd(runEndWaitMs);
    expect(data?.endpoints?.agents?.backgroundTasks?.runEndWaitMs).toBe(runEndWaitMs);
  });

  it.each([-1, 1_800_001, 1.5])(
    'rejects an unsafe wait at the end of a run: %s',
    (runEndWaitMs) => {
      expect(parseRunEnd(runEndWaitMs).success).toBe(false);
    },
  );

  it('accepts a bounded durable completion result limit', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      endpoints: { agents: { backgroundTasks: { completionResultMaxChars: 4096 } } },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.endpoints?.agents?.backgroundTasks?.completionResultMaxChars).toBe(4096);
    }
  });

  it.each([0, 64 * 1024 + 1])('rejects an unsafe completion result limit: %s', (limit) => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        endpoints: { agents: { backgroundTasks: { completionResultMaxChars: limit } } },
      }).success,
    ).toBe(false);
  });
});

describe('speech.tts.cacheMaxEntries', () => {
  it.each([0, 2, 50])('preserves an entry limit of %i', (cacheMaxEntries) => {
    const config = configSchema.parse({ version: '1.0', speech: { tts: { cacheMaxEntries } } });
    expect(config.speech?.tts?.cacheMaxEntries).toBe(cacheMaxEntries);
  });

  it.each([-1, 0.5])('rejects an invalid entry limit of %s', (cacheMaxEntries) => {
    expect(
      configSchema.safeParse({ version: '1.0', speech: { tts: { cacheMaxEntries } } }).success,
    ).toBe(false);
  });
});

describe('speech.tts.prefetchChunks', () => {
  it.each([1, 4, 32])('preserves a prefetch concurrency of %i', (prefetchChunks) => {
    const config = configSchema.parse({ version: '1.0', speech: { tts: { prefetchChunks } } });
    expect(config.speech?.tts?.prefetchChunks).toBe(prefetchChunks);
  });

  it.each([0, -1, 1.5, 33])('rejects an invalid prefetch concurrency of %s', (prefetchChunks) => {
    expect(
      configSchema.safeParse({ version: '1.0', speech: { tts: { prefetchChunks } } }).success,
    ).toBe(false);
  });
});

describe('speechTab schema', () => {
  it.each(['browser', 'external', 'openai', 'azureOpenAI'])(
    'accepts the speech-to-text engine "%s"',
    (engineSTT) => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { speechTab: { speechToText: { engineSTT } } },
      });

      expect(result.success).toBe(true);
    },
  );

  it('rejects an unknown speech-to-text engine', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      speech: { speechTab: { speechToText: { engineSTT: 'unknown' } } },
    });

    expect(result.success).toBe(false);
  });

  it.each(['browser', 'external', 'openai', 'azureOpenAI', 'elevenlabs', 'localai'])(
    'accepts the text-to-speech engine "%s"',
    (engineTTS) => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { speechTab: { textToSpeech: { engineTTS } } },
      });

      expect(result.success).toBe(true);
    },
  );

  it('rejects an unknown text-to-speech engine', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      speech: { speechTab: { textToSpeech: { engineTTS: 'unknown' } } },
    });

    expect(result.success).toBe(false);
  });
});

describe('resolveEndpointType', () => {
  describe('non-agents endpoints', () => {
    it('returns the config type for a custom endpoint', () => {
      expect(resolveEndpointType(endpointsConfig, 'Moonshot')).toBe(EModelEndpoint.custom);
    });

    it('returns the config type for a custom endpoint with spaces', () => {
      expect(resolveEndpointType(endpointsConfig, 'Some Endpoint')).toBe(EModelEndpoint.custom);
    });

    it('returns the endpoint itself for a standard endpoint without a type field', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.openAI)).toBe(
        EModelEndpoint.openAI,
      );
    });

    it('returns the endpoint itself for anthropic', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.anthropic)).toBe(
        EModelEndpoint.anthropic,
      );
    });

    it('ignores agentProvider when endpoint is not agents', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.openAI, 'Moonshot')).toBe(
        EModelEndpoint.openAI,
      );
    });
  });

  describe('agents endpoint with provider', () => {
    it('resolves to custom for a custom agent provider', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Moonshot')).toBe(
        EModelEndpoint.custom,
      );
    });

    it('resolves to custom for a custom agent provider with spaces', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Some Endpoint')).toBe(
        EModelEndpoint.custom,
      );
    });

    it('returns the provider itself for a standard agent provider (no type field)', () => {
      expect(
        resolveEndpointType(endpointsConfig, EModelEndpoint.agents, EModelEndpoint.openAI),
      ).toBe(EModelEndpoint.openAI);
    });

    it('returns bedrock for a bedrock agent provider', () => {
      expect(
        resolveEndpointType(endpointsConfig, EModelEndpoint.agents, EModelEndpoint.bedrock),
      ).toBe(EModelEndpoint.bedrock);
    });

    it('returns the provider name when provider is not in endpointsConfig', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'UnknownProvider')).toBe(
        'UnknownProvider',
      );
    });
  });

  describe('agents endpoint without provider', () => {
    it('falls back to agents when no provider', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents)).toBe(
        EModelEndpoint.agents,
      );
    });

    it('falls back to agents when provider is null', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents, null)).toBe(
        EModelEndpoint.agents,
      );
    });

    it('falls back to agents when provider is undefined', () => {
      expect(resolveEndpointType(endpointsConfig, EModelEndpoint.agents, undefined)).toBe(
        EModelEndpoint.agents,
      );
    });
  });

  describe('edge cases', () => {
    it('returns undefined for null endpoint', () => {
      expect(resolveEndpointType(endpointsConfig, null)).toBeUndefined();
    });

    it('returns undefined for undefined endpoint', () => {
      expect(resolveEndpointType(endpointsConfig, undefined)).toBeUndefined();
    });

    it('handles null endpointsConfig', () => {
      expect(resolveEndpointType(null, EModelEndpoint.agents, 'Moonshot')).toBe('Moonshot');
    });

    it('handles undefined endpointsConfig', () => {
      expect(resolveEndpointType(undefined, 'Moonshot')).toBe('Moonshot');
    });
  });
});

describe('resolveEndpointType + getEndpointFileConfig integration', () => {
  const fileConfig = mergeFileConfig({
    endpoints: {
      Moonshot: { fileLimit: 5 },
      [EModelEndpoint.agents]: { fileLimit: 20 },
      default: { fileLimit: 10 },
    },
  });

  it('agent with Moonshot provider uses Moonshot-specific config', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Moonshot');
    const config = getEndpointFileConfig({
      fileConfig,
      endpointType,
      endpoint: 'Moonshot',
    });
    expect(config.fileLimit).toBe(5);
  });

  it('agent with provider not in fileConfig falls back through custom → agents', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Gemini');
    const config = getEndpointFileConfig({
      fileConfig,
      endpointType,
      endpoint: 'Gemini',
    });
    expect(config.fileLimit).toBe(20);
  });

  it('agent without provider falls back to agents config', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents);
    const config = getEndpointFileConfig({
      fileConfig,
      endpointType,
      endpoint: EModelEndpoint.agents,
    });
    expect(config.fileLimit).toBe(20);
  });

  it('custom fallback is used when present and provider has no specific config', () => {
    const fileConfigWithCustom = mergeFileConfig({
      endpoints: {
        custom: { fileLimit: 15 },
        [EModelEndpoint.agents]: { fileLimit: 20 },
        default: { fileLimit: 10 },
      },
    });
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Gemini');
    const config = getEndpointFileConfig({
      fileConfig: fileConfigWithCustom,
      endpointType,
      endpoint: 'Gemini',
    });
    expect(config.fileLimit).toBe(15);
  });

  it('non-agents custom endpoint uses its specific config directly', () => {
    const endpointType = resolveEndpointType(endpointsConfig, 'Moonshot');
    const config = getEndpointFileConfig({
      fileConfig,
      endpointType,
      endpoint: 'Moonshot',
    });
    expect(config.fileLimit).toBe(5);
  });

  it('non-agents standard endpoint falls back to default when no specific config', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.openAI);
    const config = getEndpointFileConfig({
      fileConfig,
      endpointType,
      endpoint: EModelEndpoint.openAI,
    });
    expect(config.fileLimit).toBe(10);
  });
});

describe('resolveEndpointType + isDocumentSupportedProvider (upload menu)', () => {
  it('agent with custom provider shows "Upload to Provider" (custom is document-supported)', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Moonshot');
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('agent with custom provider with spaces shows "Upload to Provider"', () => {
    const endpointType = resolveEndpointType(
      endpointsConfig,
      EModelEndpoint.agents,
      'Some Endpoint',
    );
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('agent without provider falls back to agents (not document-supported)', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents);
    expect(isDocumentSupportedProvider(endpointType)).toBe(false);
  });

  it('agent with openAI provider is document-supported', () => {
    const endpointType = resolveEndpointType(
      endpointsConfig,
      EModelEndpoint.agents,
      EModelEndpoint.openAI,
    );
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('agent with anthropic provider is document-supported', () => {
    const endpointType = resolveEndpointType(
      endpointsConfig,
      EModelEndpoint.agents,
      EModelEndpoint.anthropic,
    );
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('agent with bedrock provider is document-supported', () => {
    const endpointType = resolveEndpointType(
      endpointsConfig,
      EModelEndpoint.agents,
      EModelEndpoint.bedrock,
    );
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('direct custom endpoint (not agents) is document-supported', () => {
    const endpointType = resolveEndpointType(endpointsConfig, 'Moonshot');
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('direct standard endpoint is document-supported', () => {
    const endpointType = resolveEndpointType(endpointsConfig, EModelEndpoint.openAI);
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it('agent with unknown provider not in endpointsConfig is not document-supported', () => {
    const endpointType = resolveEndpointType(
      endpointsConfig,
      EModelEndpoint.agents,
      'UnknownProvider',
    );
    expect(isDocumentSupportedProvider(endpointType)).toBe(false);
  });

  it('same custom endpoint shows same result whether used directly or through agents', () => {
    const directType = resolveEndpointType(endpointsConfig, 'Moonshot');
    const agentType = resolveEndpointType(endpointsConfig, EModelEndpoint.agents, 'Moonshot');
    expect(isDocumentSupportedProvider(directType)).toBe(isDocumentSupportedProvider(agentType));
  });
});

describe('any custom endpoint is document-supported regardless of name', () => {
  const arbitraryNames = [
    'My LLM Gateway',
    'company-internal-api',
    'LiteLLM Proxy',
    'test_endpoint_123',
    'AI Studio',
    'ACME Corp',
    'localhost:8080',
  ];

  const configWithArbitraryEndpoints: TEndpointsConfig = {
    [EModelEndpoint.agents]: { userProvide: false, order: 1 },
    ...Object.fromEntries(
      arbitraryNames.map((name) => [
        name,
        { type: EModelEndpoint.custom, userProvide: false, order: 9999 },
      ]),
    ),
  };

  it.each(arbitraryNames)('direct custom endpoint "%s" is document-supported', (name) => {
    const endpointType = resolveEndpointType(configWithArbitraryEndpoints, name);
    expect(endpointType).toBe(EModelEndpoint.custom);
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it.each(arbitraryNames)('agent with custom provider "%s" is document-supported', (name) => {
    const endpointType = resolveEndpointType(
      configWithArbitraryEndpoints,
      EModelEndpoint.agents,
      name,
    );
    expect(endpointType).toBe(EModelEndpoint.custom);
    expect(isDocumentSupportedProvider(endpointType)).toBe(true);
  });

  it.each(arbitraryNames)(
    '"%s" resolves the same whether used directly or through an agent',
    (name) => {
      const directType = resolveEndpointType(configWithArbitraryEndpoints, name);
      const agentType = resolveEndpointType(
        configWithArbitraryEndpoints,
        EModelEndpoint.agents,
        name,
      );
      expect(directType).toBe(agentType);
    },
  );
});

describe('endpoints.catalogModelsTtlMs', () => {
  const parse = (catalogModelsTtlMs: unknown) =>
    configSchema.safeParse({ version: '1.0', endpoints: { catalogModelsTtlMs } });

  it('accepts zero up to one hour of whole milliseconds', () => {
    for (const value of [0, 120_000, 3_600_000]) {
      expect(parse(value).success).toBe(true);
    }
  });

  it('rejects negative, fractional and longer lifetimes', () => {
    for (const value of [-1, 1.5, 3_600_001, '120000']) {
      expect(parse(value).success).toBe(false);
    }
  });
});

describe('allowedAddressesSchema', () => {
  describe('accepts valid entries', () => {
    it.each([
      ['localhost:11434', 'lowercase hostname with port'],
      ['LOCALHOST:11434', 'uppercase hostname with port (preserved as-is by Zod)'],
      ['ollama.internal:11434', 'private-tld hostname with port'],
      ['host.docker.internal:11434', 'multi-segment hostname with port'],
      ['10.0.0.5:11434', 'RFC 1918 10.x with port'],
      ['192.168.1.1:8080', 'RFC 1918 192.168.x with port'],
      ['172.16.0.1:443', 'RFC 1918 172.16.x with port'],
      ['127.0.0.1:11434', 'loopback IPv4 with port'],
      ['169.254.169.254:80', 'link-local / cloud metadata with port'],
      ['192.0.0.1:80', 'RFC 5736 IETF protocol assignments with port'],
      ['100.64.0.1:8080', 'CGNAT with port'],
      ['[::1]:11434', 'bracketed IPv6 loopback with port'],
      ['[fc00::1]:8080', 'IPv6 unique-local with port'],
      ['[fd00::1]:8080', 'IPv6 unique-local with port'],
      ['[fe80::1]:8080', 'IPv6 link-local with port'],
      ['[fec0::1]:8080', 'IPv6 site-local with port'],
      ['[ff02::1]:8080', 'IPv6 multicast with port'],
      ['168.63.129.16:80', 'Azure platform services with port'],
      ['[::ffff:a83f:8110]:80', 'IPv4-mapped Azure platform address'],
      ['[::ffff:10.0.0.5]:8080', 'IPv4-mapped IPv6 of a private address'],
      ['[::ffff:0:10.0.0.1]:8080', 'IPv4-translated dotted private address'],
      ['[::ffff:0:a00:1]:8080', 'IPv4-translated hex private address'],
      ['[::ffff:0:a9fe:a9fe]:80', 'IPv4-translated metadata address'],
      ['[0:0:0:0:ffff:0:10.0.0.1]:8080', 'expanded IPv4-translated address'],
      ['[0000:0000:0000:0000:FFFF:0000:0A00:0001]:8080', 'padded translated address'],
      ['[64:ff9b::a00:1]:8080', 'NAT64 embedding private 10.0.0.1'],
      ['[2002:a00:1::]:8080', '6to4 embedding private 10.0.0.1'],
      ['[2001::ffff:f5ff:fffe]:8080', 'Teredo embedding a private address'],
    ])('accepts "%s" (%s)', (entry) => {
      expect(allowedAddressesSchema.parse([entry])).toEqual([entry]);
    });

    it('accepts an empty / omitted list', () => {
      expect(allowedAddressesSchema.parse(undefined)).toBeUndefined();
      expect(allowedAddressesSchema.parse([])).toEqual([]);
    });
  });

  describe('rejects invalid shapes', () => {
    it.each([
      ['', 'empty string'],
      ['   ', 'whitespace-only'],
      ['10.0.0.5\t', 'embedded tab'],
      ['10.0.0.5\n', 'embedded newline'],
      ['10.0.0.5 ', 'trailing space'],
      ['http://10.0.0.5', 'http URL'],
      ['https://internal.example', 'https URL'],
      ['ws://10.0.0.5', 'ws URL'],
      ['10.0.0.0/24', 'CIDR range'],
      ['[64:ff9b::808:808]:8080', 'NAT64 embedding public 8.8.8.8'],
      ['[::ffff:0:808:808]:8080', 'translated public IPv4 in hex form'],
      ['[::ffff:0:8.8.8.8]:8080', 'translated public IPv4 in dotted form'],
      ['[::ffff:1:a00:1]:8080', 'address outside the translated prefix'],
      ['[2002:808:808::]:8080', '6to4 embedding public 8.8.8.8'],
      ['168.63.129.17:80', 'public neighbour of the Azure platform address'],
      ['/path', 'leading slash / path'],
      ['10.0.0.5/api', 'embedded path'],
      ['localhost', 'bare hostname'],
      ['10.0.0.5', 'bare IPv4'],
      ['::1', 'bare IPv6'],
      ['[::1]', 'bracketed IPv6 without port'],
      ['localhost:0', 'port 0'],
      ['localhost:65536', 'port above range'],
      ['localhost:http', 'non-numeric port'],
      [':11434', 'missing host'],
    ])('rejects "%s" (%s)', (entry) => {
      expect(() => allowedAddressesSchema.parse([entry])).toThrow();
    });

    it.each([['localhost:8080'], ['10.0.0.5:11434'], ['ollama.internal:443'], ['[::1]:8080']])(
      'accepts host:port shape "%s"',
      (entry) => {
        expect(allowedAddressesSchema.parse([entry])).toEqual([entry]);
      },
    );
  });

  describe('private-IP scoping', () => {
    it.each([
      ['8.8.8.8:53', 'public DNS'],
      ['1.1.1.1:53', 'public DNS'],
      ['93.184.216.34:443', 'public web (example.com)'],
      ['172.32.0.1:8080', 'just outside RFC 1918'],
      ['172.15.255.255:8080', 'just outside RFC 1918 lower'],
      ['169.253.255.255:8080', 'just outside link-local'],
      ['100.63.255.255:8080', 'just outside CGNAT'],
      ['100.128.0.1:8080', 'just outside CGNAT upper'],
      ['198.20.0.1:8080', 'just outside benchmarking range'],
      ['[2001:4860:4860::8888]:443', 'public IPv6 (Google DNS)'],
      ['[2606:4700:4700::1111]:443', 'public IPv6 (Cloudflare DNS)'],
    ])('rejects public IP literal "%s" (%s)', (entry) => {
      const result = allowedAddressesSchema.safeParse([entry]);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.message).toMatch(/scoped to private IP space/);
      }
    });
  });

  describe('one issue per refused entry', () => {
    it.each([
      ['', 'empty'],
      ['   ', 'empty'],
      ['http://localhost:11434', 'format'],
      ['10.0.0.0/24', 'format'],
      ['10.0.0.5 ', 'format'],
      ['localhost', 'missing_port'],
      ['10.0.0.5', 'missing_port'],
      ['localhost:0', 'missing_port'],
      ['8.8.8.8:53', 'public_ip'],
      ['[2001:4860:4860::8888]:443', 'public_ip'],
    ])('reports "%s" once, as %s', (entry, reason) => {
      expect(getAllowedAddressEntryIssue(entry)).toBe(reason);
      const result = allowedAddressesSchema.safeParse([entry]);
      expect(result.success).toBe(false);
      if (result.success) {
        return;
      }
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]).toMatchObject({
        code: 'custom',
        path: [0],
        params: { reason },
      });
    });

    it.each([['localhost:11434'], ['10.0.0.5:11434'], ['[::1]:8080'], ['ollama.internal:443']])(
      'accepts "%s" without an issue',
      (entry) => {
        expect(getAllowedAddressEntryIssue(entry)).toBeNull();
      },
    );

    it('keeps the message of the rule an entry fails', () => {
      const messages = ['', 'http://x', 'localhost', '8.8.8.8:53'].map((entry) => {
        const result = allowedAddressesSchema.safeParse([entry]);
        return result.success ? undefined : result.error.issues[0]?.message;
      });
      expect(messages).toEqual([
        'allowedAddresses entries must be non-empty',
        'allowedAddresses entries must be host:port pairs — no URLs, paths, CIDR ranges, or whitespace',
        'allowedAddresses entries must include a port, for example localhost:11434 or [::1]:11434',
        'allowedAddresses is scoped to private IP space — public IP literals are not permitted (use hostname:port if it resolves to a private IP)',
      ]);
    });

    it('reports a bare host in a config section once', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        endpoints: { allowedAddresses: ['localhost'] },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toEqual([
          expect.objectContaining({
            path: ['endpoints', 'allowedAddresses', 0],
            params: { reason: 'missing_port' },
          }),
        ]);
      }
    });
  });

  describe('integration with configSchema', () => {
    it.each(['actions', 'mcpSettings'] as const)(
      'accepts translated private-address exemptions on %s',
      (section) => {
        const allowedAddresses = ['[::ffff:0:10.0.0.1]:8080'];
        const result = configSchema.safeParse({
          version: '1.0',
          [section]: { allowedAddresses },
        });
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data[section]?.allowedAddresses).toEqual(allowedAddresses);
        }
      },
    );

    it('accepts the field on endpoints', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        endpoints: {
          allowedAddresses: ['10.0.0.5:11434', 'ollama.internal:11434'],
        },
      });
      expect(result.success).toBe(true);
    });

    it('limits the calls that wait for an answer, with defaults', () => {
      const read = (questions: object) =>
        configSchema.safeParse({ version: '1.0', mcpSettings: { questions } });
      expect(read({}).data?.mcpSettings?.questions).toEqual({
        maxRounds: 5,
        maxOpenCalls: 5,
        maxResultBytes: 32 * 1024 * 1024,
        maxWaitMs: 600_000,
      });
      expect(read({ maxOpenCalls: 0 }).success).toBe(true);
      expect(read({ maxOpenCalls: -1 }).success).toBe(false);
      expect(read({ maxOpenCalls: 101 }).success).toBe(false);
      expect(read({ maxResultBytes: 0 }).success).toBe(false);
      expect(read({ maxResultBytes: 256 * 1024 * 1024 + 1 }).success).toBe(false);
      expect(read({ maxWaitMs: 86_400_000 }).success).toBe(true);
      expect(read({ maxWaitMs: 86_400_001 }).success).toBe(false);
      expect(read({ maxWaitMs: 0 }).success).toBe(false);
    });

    it('accepts the field on mcpSettings', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        mcpSettings: { allowedAddresses: ['127.0.0.1:8080'] },
      });
      expect(result.success).toBe(true);
    });

    it('defaults and validates MCP catalog recovery controls', () => {
      const defaults = configSchema.parse({ version: '1.0', mcpSettings: {} });
      expect(defaults.mcpSettings?.catalogRecovery).toEqual({
        discoveryBackoffMs: [300_000, 600_000, 1_200_000, 1_800_000],
        discoveryTimeoutMs: 3_000,
        discoverySettleGraceMs: 10_000,
        reauthRetryMs: 1_800_000,
        maxStateEntries: 10_000,
        maxDetachedDiscoveries: 3,
        generationReadTimeoutMs: 500,
        authorizationFenceRetryMs: [0, 50, 200],
        authorizationFenceTimeoutMs: 1_000,
        authorizationFenceRetryIntervalMs: 30_000,
        authorizationFenceRetryBatchSize: 100,
      });

      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { discoveryBackoffMs: [] } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { discoveryTimeoutMs: 0 } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { discoverySettleGraceMs: -1 } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { maxDetachedDiscoveries: 0 } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.parse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { discoverySettleGraceMs: 0 } },
        }).mcpSettings?.catalogRecovery.discoverySettleGraceMs,
      ).toBe(0);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { authorizationFenceRetryMs: [-1] } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { authorizationFenceTimeoutMs: 0 } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { authorizationFenceRetryIntervalMs: 0 } },
        }).success,
      ).toBe(false);
      expect(
        configSchema.safeParse({
          version: '1.0',
          mcpSettings: { catalogRecovery: { authorizationFenceRetryBatchSize: 0 } },
        }).success,
      ).toBe(false);
    });

    it('accepts the field on actions', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        actions: { allowedAddresses: ['host.docker.internal:8080'] },
      });
      expect(result.success).toBe(true);
    });

    it('rejects a public IP at the endpoints location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        endpoints: { allowedAddresses: ['8.8.8.8:53'] },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a CIDR range at the mcpSettings location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        mcpSettings: { allowedAddresses: ['10.0.0.0/24'] },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a bare host at the actions location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        actions: { allowedAddresses: ['localhost'] },
      });
      expect(result.success).toBe(false);
    });

    it('accepts the field on speech.stt', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { stt: { allowedAddresses: ['127.0.0.1:8080'] } },
      });
      expect(result.success).toBe(true);
    });

    it('accepts the field on speech.tts', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { tts: { allowedAddresses: ['localhost:11434', 'ollama.internal:11434'] } },
      });
      expect(result.success).toBe(true);
    });

    it('accepts the field on ocr', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        ocr: { allowedAddresses: ['10.0.0.5:443'] },
      });
      expect(result.success).toBe(true);
    });

    it('omitting the field on ocr leaves it undefined', () => {
      const result = configSchema.safeParse({ version: '1.0', ocr: {} });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.ocr?.allowedAddresses).toBeUndefined();
      }
    });

    it('rejects a public IP at the speech.stt location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { stt: { allowedAddresses: ['8.8.8.8:53'] } },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a bare host at the speech.tts location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        speech: { tts: { allowedAddresses: ['localhost'] } },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a CIDR range at the ocr location', () => {
      const result = configSchema.safeParse({
        version: '1.0',
        ocr: { allowedAddresses: ['10.0.0.0/24'] },
      });
      expect(result.success).toBe(false);
    });
  });
});

describe('webSearchSchema', () => {
  it('accepts a reranker timeout within the Node timer range and rejects invalid values', () => {
    expect(webSearchSchema.parse({ rerankerTimeout: 30000 }).rerankerTimeout).toBe(30000);
    expect(webSearchSchema.parse({ rerankerTimeout: 2_147_483_647 }).rerankerTimeout).toBe(
      2_147_483_647,
    );
    expect(webSearchSchema.parse({}).rerankerTimeout).toBeUndefined();
    expect(() => webSearchSchema.parse({ rerankerTimeout: 0 })).toThrow();
    expect(() => webSearchSchema.parse({ rerankerTimeout: -1 })).toThrow();
    expect(() => webSearchSchema.parse({ rerankerTimeout: 1.5 })).toThrow();
    expect(() => webSearchSchema.parse({ rerankerTimeout: 2_147_483_648 })).toThrow();
  });

  it('accepts Tavily string modes for answer and raw content options', () => {
    const result = webSearchSchema.parse({
      tavilySearchOptions: {
        includeAnswer: 'advanced',
        includeRawContent: 'markdown',
        safeSearch: false,
      },
    });

    expect(result.tavilySearchOptions?.includeAnswer).toBe('advanced');
    expect(result.tavilySearchOptions?.includeRawContent).toBe('markdown');
    expect(result.tavilySearchOptions?.safeSearch).toBe(false);
  });

  it('accepts Tavily scraper options', () => {
    const result = webSearchSchema.parse({
      tavilyScraperOptions: {
        extractDepth: 'advanced',
        format: 'text',
        includeFavicon: true,
        timeout: 15000,
      },
    });

    expect(result.tavilyScraperOptions?.extractDepth).toBe('advanced');
    expect(result.tavilyScraperOptions?.format).toBe('text');
    expect(result.tavilyScraperOptions?.includeFavicon).toBe(true);
    expect(result.tavilyScraperOptions?.timeout).toBe(15000);
  });

  it('rejects invalid Tavily search options', () => {
    expect(() =>
      webSearchSchema.parse({
        tavilySearchOptions: {
          searchDepth: 'invalid',
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        tavilySearchOptions: {
          maxResults: 0,
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        tavilySearchOptions: {
          timeout: 120001,
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        tavilyScraperOptions: {
          timeout: 120001,
        },
      }),
    ).toThrow();
  });

  it('accepts Keenable search options', () => {
    const result = webSearchSchema.parse({
      keenableSearchOptions: {
        maxResults: 7,
        site: 'example.com',
        attributionTitle: 'LibreChat',
        timeout: 15000,
      },
    });

    expect(result.keenableSearchOptions?.maxResults).toBe(7);
    expect(result.keenableSearchOptions?.site).toBe('example.com');
    expect(result.keenableSearchOptions?.attributionTitle).toBe('LibreChat');
    expect(result.keenableSearchOptions?.timeout).toBe(15000);
  });

  it('rejects invalid Keenable search options', () => {
    expect(() =>
      webSearchSchema.parse({
        keenableSearchOptions: {
          maxResults: 0,
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        keenableSearchOptions: {
          timeout: 120001,
        },
      }),
    ).toThrow();
  });

  it('accepts Keenable as a scraper provider with its options', () => {
    const result = webSearchSchema.parse({
      searchProvider: 'keenable',
      scraperProvider: 'keenable',
      rerankerType: 'none',
      keenableScraperOptions: {
        attributionTitle: 'LibreChat',
        timeout: 15000,
      },
    });

    expect(result.scraperProvider).toBe('keenable');
    expect(result.keenableScraperOptions?.attributionTitle).toBe('LibreChat');
    expect(result.keenableScraperOptions?.timeout).toBe(15000);
  });

  it('rejects invalid Keenable scraper options', () => {
    expect(() =>
      webSearchSchema.parse({
        keenableScraperOptions: {
          timeout: 120001,
        },
      }),
    ).toThrow();
  });

  it('accepts SearXNG search options', () => {
    const result = webSearchSchema.parse({
      searxngSearchOptions: {
        engines: 'google,bing,startpage,qwant',
        language: 'en',
        timeRange: 'month',
        timeout: 15000,
      },
    });

    expect(result.searxngSearchOptions?.engines).toBe('google,bing,startpage,qwant');
    expect(result.searxngSearchOptions?.language).toBe('en');
    expect(result.searxngSearchOptions?.timeRange).toBe('month');
    expect(result.searxngSearchOptions?.timeout).toBe(15000);
  });

  it('normalizes a SearXNG engine list into a comma-separated string', () => {
    const result = webSearchSchema.parse({
      searxngSearchOptions: {
        engines: ['google', 'bing', 'startpage', 'qwant'],
      },
    });

    expect(result.searxngSearchOptions?.engines).toBe('google,bing,startpage,qwant');
  });

  it('trims whitespace and empty entries from SearXNG engines', () => {
    const result = webSearchSchema.parse({
      searxngSearchOptions: {
        engines: 'google, bing , , startpage',
      },
    });

    expect(result.searxngSearchOptions?.engines).toBe('google,bing,startpage');
  });

  it('treats a blank SearXNG engines value as unset', () => {
    const result = webSearchSchema.parse({
      searxngSearchOptions: {
        engines: '  ,  ',
      },
    });

    expect(result.searxngSearchOptions?.engines).toBeUndefined();
  });

  it('rejects invalid SearXNG search options', () => {
    expect(() =>
      webSearchSchema.parse({
        searxngSearchOptions: {
          timeRange: 'week',
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        searxngSearchOptions: {
          timeout: 120001,
        },
      }),
    ).toThrow();

    expect(() =>
      webSearchSchema.parse({
        searxngSearchOptions: {
          engines: 42,
        },
      }),
    ).toThrow();
  });

  it('rejects a zero SearXNG timeout, which axios reads as no timeout at all', () => {
    expect(() =>
      webSearchSchema.parse({
        searxngSearchOptions: {
          timeout: 0,
        },
      }),
    ).toThrow();
  });
});

describe('bedrockModels defaults', () => {
  /**
   * Bedrock rejects on-demand Converse invocation of Claude 4+ foundation-model
   * IDs ("Retry your request with the ID or ARN of an inference profile"), so
   * every Claude 4+ default must ship as a cross-region profile ID or the model
   * fails on first use.
   */
  const claude4Plus =
    /claude-(?:[4-9](?:-\d+)?-(?:sonnet|opus|haiku)|(?:sonnet|opus|haiku|fable)-[4-9])/;

  it('uses a cross-region inference profile for every Claude 4+ entry', () => {
    const bare = bedrockModels.filter(
      (model) => claude4Plus.test(model) && !/^(?:global|us)\./.test(model),
    );

    expect(bare).toEqual([]);
  });

  it.each([
    'anthropic.claude-3-5-sonnet-20241022-v2:0',
    'anthropic.claude-3-5-sonnet-20240620-v1:0',
    'anthropic.claude-3-5-haiku-20241022-v1:0',
  ])('does not offer retired model %s', (model) => {
    /** These reached end of life at AWS and return ResourceNotFoundException in
     * every prefix form, so selecting one is a hard error for the user. */
    expect(bedrockModels).not.toContain(model);
  });

  it('offers no Claude 3.x model at all', () => {
    const claude3 = bedrockModels.filter((model) => /claude-3[-.]/.test(model));

    expect(claude3).toEqual([]);
  });

  it('keeps Opus 5 available as a global profile', () => {
    expect(bedrockModels).toContain('global.anthropic.claude-opus-5');
    expect(bedrockModels).not.toContain('anthropic.claude-opus-5');
  });
});

describe('rateLimits.ipv6Range', () => {
  const parse = (ipv6Range: unknown) =>
    configSchema.strict().safeParse({ version: '1.3.5', rateLimits: { ipv6Range } });

  it.each([
    false,
    0,
    {},
    { signInFactor: 0, accountFactor: false },
    { prefix: 48, signInFactor: 1, accountFactor: 2.5 },
    { prefix: 64 },
  ])('accepts %j', (value) => {
    const result = parse(value);
    expect(result.success && result.data.rateLimits?.ipv6Range).toEqual(value);
  });

  it.each([
    true,
    10,
    { prefix: 47 },
    { prefix: 65 },
    { prefix: 56.5 },
    { signInFactor: 0.5 },
    { signInFactor: -1 },
    { accountFactor: true },
    { signinFactor: 0 },
    { prefix: 64, enabled: false },
  ])('refuses %j', (value) => {
    expect(parse(value).success).toBe(false);
  });
});

describe('MCP Apps configuration', () => {
  it.each([
    [
      undefined,
      {
        enabled: false,
        legacyHtmlEnabled: true,
        maxPersistedAppBytes: DEFAULT_MCP_APP_PERSISTED_BYTES,
        maxAdmissionRequestsPerMinute: DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
        maxActiveViews: DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
        maxActionPreviewChars: DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
      },
    ],
    [
      true,
      {
        enabled: true,
        legacyHtmlEnabled: true,
        maxPersistedAppBytes: DEFAULT_MCP_APP_PERSISTED_BYTES,
        maxAdmissionRequestsPerMinute: DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
        maxActiveViews: DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
        maxActionPreviewChars: DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
      },
    ],
    [
      false,
      {
        enabled: false,
        legacyHtmlEnabled: false,
        maxPersistedAppBytes: DEFAULT_MCP_APP_PERSISTED_BYTES,
        maxAdmissionRequestsPerMinute: DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
        maxActiveViews: DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
        maxActionPreviewChars: DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
      },
    ],
  ])('resolves raw apps value %s to the effective policy', (value, expected) => {
    expect(resolveMCPAppsPolicy(value)).toEqual(expected);
  });

  it('defaults and validates deployment-owned sandbox limits', () => {
    expect(configSchema.parse({ version: '1.2.1' }).mcpAppSandbox).toEqual({
      ...DEFAULT_MCP_APP_CSP_LIMITS,
      maxPersistedAppBytes: DEFAULT_MCP_APP_PERSISTED_BYTES,
      maxPersistedMessageBytes: 12 * 1024 * 1024,
      maxAdmissionRequestsPerMinute: DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
      maxActiveViews: DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
      maxActionPreviewChars: DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
      operationLimits: DEFAULT_MCP_APP_OPERATION_LIMITS,
    });
    expect(
      configSchema.parse({
        version: '1.2.1',
        mcpAppSandbox: {
          maxSourcesPerDirective: 64,
          maxSerializedLength: 8192,
          maxPersistedAppBytes: 2048,
          maxPersistedMessageBytes: 1024 * 1024,
          maxAdmissionRequestsPerMinute: 480,
          maxActiveViews: 7,
          maxActionPreviewChars: 32768,
          operationLimits: {
            maxBytes: 6 * 1024 * 1024,
            timeoutMs: 45_000,
            maxActive: 8,
            maxActivePerUser: 3,
          },
          url: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
        },
      }).mcpAppSandbox,
    ).toEqual({
      maxSourcesPerDirective: 64,
      maxSerializedLength: 8192,
      maxPersistedAppBytes: 2048,
      maxPersistedMessageBytes: 1024 * 1024,
      maxAdmissionRequestsPerMinute: 480,
      maxActiveViews: 7,
      maxActionPreviewChars: 32768,
      operationLimits: {
        maxBytes: 6 * 1024 * 1024,
        timeoutMs: 45_000,
        maxActive: 8,
        maxActivePerUser: 3,
      },
      url: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
    });
    for (const mcpAppSandbox of [
      { maxSourcesPerDirective: 0 },
      { maxSourcesPerDirective: 1.5 },
      { maxSerializedLength: -1 },
      { maxSerializedLength: 1.5 },
      { maxSerializedLength: Number.MAX_SAFE_INTEGER + 1 },
      { maxPersistedMessageBytes: 0 },
      { maxPersistedMessageBytes: 1.5 },
      { maxPersistedMessageBytes: 12 * 1024 * 1024 + 1 },
      { maxPersistedAppBytes: 0 },
      { maxPersistedAppBytes: 1.5 },
      { maxPersistedAppBytes: MAX_MCP_APP_PERSISTED_BYTES + 1 },
      { maxAdmissionRequestsPerMinute: 0 },
      { maxAdmissionRequestsPerMinute: 1.5 },
      { maxAdmissionRequestsPerMinute: Number.MAX_SAFE_INTEGER + 1 },
      { maxActiveViews: 0 },
      { maxActiveViews: 1.5 },
      { maxActiveViews: MAX_MCP_APP_ACTIVE_VIEWS + 1 },
      { maxActionPreviewChars: 0 },
      { maxActionPreviewChars: 1.5 },
      { maxActionPreviewChars: MAX_MCP_APP_ACTION_PREVIEW_CHARS + 1 },
      { operationLimits: { maxBytes: 0 } },
      { operationLimits: { maxBytes: 16 * 1024 * 1024 + 1 } },
      { operationLimits: { timeoutMs: 10 * 60_000 + 1 } },
      { operationLimits: { maxActive: 0 } },
      { operationLimits: { maxActive: 257 } },
      { operationLimits: { maxActivePerUser: 0 } },
      { operationLimits: { maxActivePerUser: 257 } },
      { url: '/api/mcp/sandbox' },
      { url: 'ftp://mcp-sandbox.example.com/api/mcp/sandbox' },
    ]) {
      expect(configSchema.safeParse({ version: '1.2.1', mcpAppSandbox }).success).toBe(false);
    }
  });

  it('carries the validated App operation limits to server-side policy consumers', () => {
    const sandbox = configSchema.parse({
      version: '1.2.1',
      mcpAppSandbox: { operationLimits: { maxBytes: 2 * 1024 * 1024 } },
    }).mcpAppSandbox;
    expect(
      resolveMCPAppsPolicy(
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        sandbox.operationLimits,
      ).operationLimits,
    ).toEqual({ ...DEFAULT_MCP_APP_OPERATION_LIMITS, maxBytes: 2 * 1024 * 1024 });
  });

  it('publishes optional runtime sandbox fields in the effective policy', () => {
    expect(
      resolveMCPAppsPolicy(
        true,
        undefined,
        2048,
        480,
        'https://mcp-sandbox.example.com/api/mcp/sandbox',
        7,
        32768,
      ),
    ).toEqual({
      enabled: true,
      legacyHtmlEnabled: true,
      maxPersistedAppBytes: 2048,
      maxAdmissionRequestsPerMinute: 480,
      maxActiveViews: 7,
      maxActionPreviewChars: 32768,
      sandboxUrl: 'https://mcp-sandbox.example.com/api/mcp/sandbox',
    });
  });

  it('defaults App request limits without requiring the parent rateLimits section', () => {
    expect(resolveMCPAppRateLimits()).toEqual({
      resourcesPerMinute: 120,
      toolCallsPerMinute: 60,
    });
  });

  it('resolves configured App request limits', () => {
    expect(
      resolveMCPAppRateLimits({
        mcpApps: { resourcesPerMinute: 2, toolCallsPerMinute: 3 },
      }),
    ).toEqual({ resourcesPerMinute: 2, toolCallsPerMinute: 3 });
  });

  it('defaults mcpSettings.fileTransfer to disabled and applies per-server narrowing', () => {
    expect(configSchema.parse({ version: '1.2.1' }).mcpSettings?.fileTransfer).toBeUndefined();
    expect(
      configSchema.parse({ version: '1.2.1', mcpSettings: { fileTransfer: {} } }).mcpSettings
        ?.fileTransfer,
    ).toEqual({
      enabled: false,
      maxFiles: DEFAULT_MCP_FILE_TRANSFER_MAX_FILES,
      maxFileBytes: DEFAULT_MCP_FILE_TRANSFER_MAX_FILE_BYTES,
      maxTotalBytes: DEFAULT_MCP_FILE_TRANSFER_MAX_TOTAL_BYTES,
    });

    expect(resolveMCPFileTransferPolicy(undefined, { enabled: true }).enabled).toBe(false);
    expect(resolveMCPFileTransferPolicy({ enabled: true }, { enabled: false }).enabled).toBe(false);
    expect(
      resolveMCPFileTransferPolicy(
        {
          enabled: true,
          maxFiles: 4,
          maxFileBytes: 1024,
          maxTotalBytes: 4096,
          allowedMimeTypes: ['Application/PDF; charset=binary', 'text/csv'],
        },
        {
          enabled: true,
          allowedMimeTypes: ['application/pdf', 'application/zip'],
        },
      ),
    ).toEqual({
      enabled: true,
      maxFiles: 4,
      maxFileBytes: 1024,
      maxTotalBytes: 4096,
      allowedMimeTypes: ['application/pdf'],
    });
  });

  it.each([0, -1, 1.5])('rejects invalid App resource request limits: %s', (value) => {
    expect(
      configSchema.safeParse({
        version: '1.3.5',
        rateLimits: { mcpApps: { resourcesPerMinute: value } },
      }).success,
    ).toBe(false);
  });

  it.each([0, -1, 1.5])('rejects invalid App tool-call limits: %s', (value) => {
    expect(
      configSchema.safeParse({
        version: '1.3.5',
        rateLimits: { mcpApps: { toolCallsPerMinute: value } },
      }).success,
    ).toBe(false);
  });
});

describe('MCP UI refresh configuration', () => {
  it('preserves configured intervals, including zero to disable polling', () => {
    const result = configSchema.parse({
      version: '1.3.5',
      interface: { mcpServers: { toolsRefreshInterval: 0, statusRefreshInterval: 60_000 } },
    });
    expect(result.interface?.mcpServers).toMatchObject({
      toolsRefreshInterval: 0,
      statusRefreshInterval: 60_000,
    });
  });

  it.each([-1, 1.5, 2_147_483_648])('rejects invalid timer intervals: %s', (interval) => {
    expect(
      configSchema.safeParse({
        version: '1.3.5',
        interface: { mcpServers: { statusRefreshInterval: interval } },
      }).success,
    ).toBe(false);
  });
});

describe('interface theme config', () => {
  const parseTheme = (theme: unknown) =>
    configSchema.safeParse({ version: '1.3.0', interface: { theme } });

  const inlineTheme = {
    version: 1,
    name: 'acme',
    modes: {
      light: {
        colors: { 'rgb-surface-primary': '255 255 255', 'rgb-text-primary': '22 21 23' },
        appearance: { controlRadius: '0.25rem' },
      },
      dark: { colors: { 'rgb-surface-primary': '31 31 28' } },
    },
    brands: { 'provider-openai': '#19C37D' },
  };

  it('is absent when not configured', () => {
    const result = configSchema.safeParse({ version: '1.3.0', interface: {} });
    expect(result.success).toBe(true);
    expect(result.success && result.data.interface.theme).toBeUndefined();
  });

  it('accepts a bundled theme name', () => {
    const result = parseTheme('clickhouse');
    expect(result.success).toBe(true);
    expect(result.success && result.data.interface.theme).toBe('clickhouse');
  });

  it('rejects an empty theme name', () => {
    expect(parseTheme('  ').success).toBe(false);
  });

  it('accepts a valid inline definition', () => {
    const result = parseTheme(inlineTheme);
    expect(result.success).toBe(true);
    expect(result.success && result.data.interface.theme).toEqual(inlineTheme);
  });

  it('rejects a malformed RGB triplet', () => {
    expect(
      parseTheme({
        ...inlineTheme,
        modes: { light: { colors: { 'rgb-surface-primary': '#ffffff' } } },
      }).success,
    ).toBe(false);
  });

  it('rejects an unsupported version', () => {
    expect(parseTheme({ ...inlineTheme, version: 2 }).success).toBe(false);
  });

  it('rejects unknown keys and color names that are not plain tokens', () => {
    expect(parseTheme({ ...inlineTheme, css: 'body {}' }).success).toBe(false);
    expect(parseTheme({ ...inlineTheme, modes: { sepia: { colors: {} } } }).success).toBe(false);
    expect(
      parseTheme({
        ...inlineTheme,
        modes: { light: { colors: { 'Surface Primary': '255 255 255' } } },
      }).success,
    ).toBe(false);
  });

  it('accepts an unknown color token name so the loader can ignore it', () => {
    expect(
      parseTheme({
        ...inlineTheme,
        modes: { light: { colors: { 'surface-primary': '255 255 255' } } },
      }).success,
    ).toBe(true);
  });

  it('accepts the ceilings and rejects values above them', () => {
    const atCeiling = {
      maxFiles: 500,
      maxInstructionsLength: 200000,
      maxDescriptionLength: 10000,
      maxSharedProjects: 1000,
    };
    expect(chatProjectsConfigSchema.parse(atCeiling)).toEqual(atCeiling);
    expect(chatProjectsConfigSchema.safeParse({ maxFiles: 501 }).success).toBe(false);
    expect(chatProjectsConfigSchema.safeParse({ maxInstructionsLength: 200001 }).success).toBe(
      false,
    );
    expect(chatProjectsConfigSchema.safeParse({ maxDescriptionLength: 10001 }).success).toBe(false);
  });

  it('accepts 0 to turn instructions or descriptions off, and nothing below it', () => {
    const off = chatProjectsConfigSchema.parse({
      maxInstructionsLength: 0,
      maxDescriptionLength: 0,
    });
    expect(off).toMatchObject({ maxInstructionsLength: 0, maxDescriptionLength: 0 });
    expect(chatProjectsConfigSchema.safeParse({ maxInstructionsLength: -1 }).success).toBe(false);
    expect(chatProjectsConfigSchema.safeParse({ maxDescriptionLength: -1 }).success).toBe(false);
  });

  it('takes project file controls and refuses unknown keys or bad patterns', () => {
    const files = {
      enabled: false,
      fileSizeLimit: 10,
      totalSizeLimit: 50,
      supportedMimeTypes: ['^application/pdf$'],
    };
    expect(chatProjectsConfigSchema.parse({ files, maxFiles: 0 })).toMatchObject({
      files,
      maxFiles: 0,
    });
    expect(chatProjectsConfigSchema.safeParse({ files: { maxFiles: 1 } }).success).toBe(false);
    expect(chatProjectsConfigSchema.safeParse({ files: { fileSizeLimit: 0 } }).success).toBe(false);
    expect(
      chatProjectsConfigSchema.safeParse({ files: { supportedMimeTypes: ['(unclosed'] } }).success,
    ).toBe(false);
  });

  it('turns project files off with files.enabled false or maxFiles 0', () => {
    expect(projectFilesEnabled(undefined)).toBe(true);
    expect(projectFilesEnabled({ maxFiles: 50 })).toBe(true);
    expect(projectFilesEnabled({ maxFiles: 0 })).toBe(false);
    expect(projectFilesEnabled({ files: { enabled: false } })).toBe(false);
  });

  it('lists 100 shared projects by default and bounds the setting', () => {
    expect(chatProjectsConfigSchema.parse({}).maxSharedProjects).toBe(100);
    expect(chatProjectsConfigSchema.parse({ maxSharedProjects: 300 }).maxSharedProjects).toBe(300);
    expect(chatProjectsConfigSchema.safeParse({ maxSharedProjects: 0 }).success).toBe(false);
    expect(chatProjectsConfigSchema.safeParse({ maxSharedProjects: 1001 }).success).toBe(false);
  });

  it('leaves maxProjectsPerUser unset by default and bounds it when set', () => {
    expect(chatProjectsConfigSchema.parse({}).maxProjectsPerUser).toBeUndefined();
    expect(chatProjectsConfigSchema.parse({ maxProjectsPerUser: 20 }).maxProjectsPerUser).toBe(20);
    expect(chatProjectsConfigSchema.safeParse({ maxProjectsPerUser: 0 }).success).toBe(false);
    expect(chatProjectsConfigSchema.safeParse({ maxProjectsPerUser: 10001 }).success).toBe(false);
  });
});

describe('policy link URLs', () => {
  const scriptUrls = [
    'javascript:alert(document.domain)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    '\u0001javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/0b1c',
  ];
  /** Unicode white space the URL parser keeps but `String.prototype.trim()` strips. */
  const trimmedScriptUrls = ['\u00a0', '\ufeff', '\u2028', '\u3000'].map(
    (space) => `${space}javascript:alert(document.domain)${space}`,
  );
  const linkUrls = [
    'https://example.com/privacy',
    'HTTP://example.com/terms',
    'https://example.com/privacy policy',
    '\u00a0https://example.com/privacy',
    'mailto:privacy@example.com',
    'tel:+15555550100',
    '/privacy',
    'legal/terms.html',
    './privacy',
    '//example.com/privacy',
    '#privacy',
    '?doc=privacy',
    '',
    '   ',
    '\u3000',
  ];
  const linkProtocols = new Set(['http:', 'https:', 'mailto:', 'tel:']);
  const parseInterface = (value: Record<string, unknown>) =>
    configSchema.safeParse({ version: '1.3.0', interface: value });

  it.each([...scriptUrls, ...trimmedScriptUrls])(
    'refuses %j, which a browser would not open as a web page, mail or phone link',
    (url) => {
      expect(isSafeLinkUrl(url)).toBe(false);
    },
  );

  it.each(linkUrls)('accepts %j, an http(s), mailto:, tel:, relative or blank link', (url) => {
    expect(isSafeLinkUrl(url)).toBe(true);
  });

  it('keeps accepting a malformed http(s) link, which a browser does not open at all', () => {
    expect(isSafeLinkUrl('https://exa mple.com')).toBe(true);
    expect(isSafeLinkUrl('http://')).toBe(true);
  });

  it('reads the scheme the URL parser reads, before and after the trim a client applies', () => {
    const base = 'https://chat.example.com/c/new';
    for (const url of [...scriptUrls, ...trimmedScriptUrls, ...linkUrls]) {
      const readable = [url, url.trim()].every((read) =>
        linkProtocols.has(new URL(read, base).protocol),
      );
      expect([isSafeLinkUrl(url), url]).toEqual([readable, url]);
    }
  });

  it('refuses a scheme behind any mix of control characters and Unicode white space', () => {
    expect(isSafeLinkUrl('\u0001\u00a0javascript:alert(1)')).toBe(false);
    expect(isSafeLinkUrl('\u00a0\t\u0001\ufeffJAVASCRIPT:alert(1)')).toBe(false);
  });

  it('judges a link with long white-space runs in time that grows linearly with its length', () => {
    const run = 100_000;
    const cases: [string, boolean][] = [
      [`https://example.com/${' '.repeat(run)}x`, true],
      [`https://example.com/${'\u00a0\t'.repeat(run / 2)}x`, true],
      [`${' '.repeat(run)}x`, true],
      [`${'\u3000'.repeat(run)}${'a'.repeat(run)}`, true],
      [`${' \u00a0\u0001'.repeat(run / 3)}javascript:alert(1)${' '.repeat(run)}x`, false],
      [`java${'\t'.repeat(run)}script:alert(1)`, false],
    ];
    for (const [url, safe] of cases) {
      const started = performance.now();
      const decision = isSafeLinkUrl(url);
      const elapsed = performance.now() - started;
      expect([decision, elapsed < 100]).toEqual([safe, true]);
    }
  });

  it('rejects a script URL in either policy link and points at the field', () => {
    for (const field of ['privacyPolicy', 'termsOfService']) {
      const result = parseInterface({ [field]: { externalUrl: 'javascript:alert(1)' } });
      expect(result.success).toBe(false);
      expect(result.success ? [] : result.error.issues.map((issue) => issue.path)).toEqual([
        ['interface', field, 'externalUrl'],
      ]);
    }
  });

  it('accepts http(s), mailto:, relative and blank policy links with their other settings', () => {
    const result = parseInterface({
      privacyPolicy: { externalUrl: 'https://example.com/privacy', openNewTab: true },
      termsOfService: { externalUrl: '/terms', modalAcceptance: true, modalContent: '# Terms' },
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.interface.privacyPolicy).toEqual({
      externalUrl: 'https://example.com/privacy',
      openNewTab: true,
    });
    expect(parseInterface({ privacyPolicy: { externalUrl: '' } }).success).toBe(true);
    expect(
      parseInterface({ privacyPolicy: { externalUrl: 'mailto:privacy@example.com' } }).success,
    ).toBe(true);
  });
});

describe('built-in endpoint model lists', () => {
  const parse = (endpoints: Record<string, unknown>) =>
    configSchema.safeParse({ version: '1.0', endpoints });

  it.each([
    EModelEndpoint.openAI,
    EModelEndpoint.google,
    EModelEndpoint.anthropic,
    EModelEndpoint.bedrock,
  ])('accepts a models list for %s', (endpoint) => {
    const result = parse({ [endpoint]: { models: ['model-a'] } });
    expect(result.success).toBe(true);
    expect(result.success && result.data.endpoints?.[endpoint]).toMatchObject({
      models: ['model-a'],
    });
  });

  it.each([EModelEndpoint.openAI, EModelEndpoint.google])(
    'rejects a non-array models value for %s',
    (endpoint) => {
      expect(parse({ [endpoint]: { models: 'model-a' } }).success).toBe(false);
    },
  );
});

describe('image input declarations', () => {
  const parse = (endpoints: Record<string, unknown>) =>
    configSchema.safeParse({ version: '1.0', endpoints });

  it.each([
    EModelEndpoint.openAI,
    EModelEndpoint.google,
    EModelEndpoint.anthropic,
    EModelEndpoint.bedrock,
  ])('keeps the endpoint and model entries of %s', (endpoint) => {
    const config = {
      vision: false,
      models: ['model-a', { name: 'model-b', vision: true }],
    };
    const result = parse({ [endpoint]: config });
    expect(result.success && result.data.endpoints?.[endpoint]).toMatchObject(config);
  });

  it('keeps a custom endpoint and its model entries', () => {
    const endpoint = {
      name: 'LiteLLM',
      apiKey: 'key',
      baseURL: 'https://litellm.example.com/v1',
      vision: false,
      models: { default: ['gpt-4o', { name: 'qwen3', vision: false }] },
    };
    const result = endpointSchema.safeParse(endpoint);
    expect(result.success && result.data).toMatchObject(endpoint);
  });

  it('keeps an Azure endpoint and its model entries', () => {
    const result = azureEndpointSchema.safeParse({
      vision: true,
      groups: [
        {
          group: 'east',
          apiKey: 'key',
          models: { 'gpt-4o': true, phi: { deploymentName: 'phi', vision: false } },
        },
      ],
    });
    expect(result.success && result.data).toMatchObject({
      vision: true,
      groups: [{ models: { phi: { deploymentName: 'phi', vision: false } } }],
    });
  });

  it('keeps a model spec declaration', () => {
    const result = tModelSpecSchema.safeParse({
      name: 'qwen',
      label: 'Qwen',
      vision: false,
      preset: { endpoint: 'LiteLLM', model: 'qwen3' },
    });
    expect(result.success && result.data.vision).toBe(false);
  });

  it('rejects a declaration that is not a boolean', () => {
    expect(parse({ openAI: { vision: 'no' } }).success).toBe(false);
    expect(parse({ openAI: { models: [{ name: 'gpt-4o', vision: 'no' }] } }).success).toBe(false);
  });
});

describe('subagent activity policy', () => {
  it('defaults operational controls through the config schema', () => {
    const parsed = configSchema.parse({
      version: '1.3.17',
      endpoints: { agents: { subagentActivity: {} } },
    });
    expect(parsed.endpoints?.agents?.subagentActivity).toEqual({
      generationJobs: true,
      generationContentBytes: 4_194_304,
      contentRecoveryEnabled: false,
      contentPageBytes: 262_144,
      contentFlushMs: 250,
      contentSettlementTimeoutMs: 1000,
      contentRecoveryGraceMs: 30_000,
      contentBatchBytes: 65_536,
      contentPendingBytes: 8_388_608,
      replayTtlMs: 300_000,
      publicationTimeoutMs: 1_000,
      retryAttempts: 3,
      retryBaseDelayMs: 100,
      recoveryDelayMs: 1_000,
      memoryMaxStreams: 1_000,
      memoryMaxBytes: 16_777_216,
    });
  });
  it('retains operator overrides and rejects unsafe budgets', () => {
    const config = {
      version: '1.3.17',
      endpoints: {
        agents: {
          subagentActivity: {
            contentRecoveryEnabled: true,
            contentPageBytes: 524_288,
            contentFlushMs: 500,
            contentSettlementTimeoutMs: 5000,
            contentRecoveryGraceMs: 60_000,
            contentBatchBytes: 131_072,
            contentPendingBytes: 16_777_216,
            replayTtlMs: 3_600_000,
            publicationTimeoutMs: 5_000,
            retryAttempts: 2,
            memoryMaxBytes: 65_536,
          },
        },
      },
    };
    expect(configSchema.parse(config).endpoints?.agents?.subagentActivity).toMatchObject(
      config.endpoints.agents.subagentActivity,
    );
    expect(
      configSchema.safeParse({
        ...config,
        endpoints: { agents: { subagentActivity: { retryAttempts: 0 } } },
      }).success,
    ).toBe(false);
  });
});

it.each([
  { baseMs: 100, maxMs: 1000 },
  { baseMs: 1000, maxMs: 600_000 },
])('accepts bounded MCP receipt retry policy %j', (mcpReceiptRetry) => {
  expect(
    configSchema.safeParse({
      version: '1.2.1',
      interface: { schedules: { use: true, mcpReceiptRetry } },
    }).success,
  ).toBe(true);
});
it.each([{ baseMs: 1 }, { maxMs: 600001 }, { baseMs: 1000, maxMs: 500 }])(
  'rejects invalid MCP receipt retry policy %j',
  (mcpReceiptRetry) => {
    expect(
      configSchema.safeParse({
        version: '1.2.1',
        interface: { schedules: { use: true, mcpReceiptRetry } },
      }).success,
    ).toBe(false);
  },
);

describe('conversation playground', () => {
  it('is on unless the deployment turns it off', () => {
    expect(interfaceSchema.parse(undefined).playground).toBe(true);
    expect(interfaceSchema.parse({}).playground).toBe(true);
    expect(interfaceSchema.parse({ playground: false }).playground).toBe(false);
    expect(interfaceSchema.safeParse({ playground: 'true' }).success).toBe(false);
  });
});

describe('conversation title ownership rollout', () => {
  it('defaults running rename on when the option is omitted', () => {
    expect(interfaceSchema.parse({}).runningChatRename).toBe(true);
  });
  it('defaults running rename on when the whole interface block is omitted', () => {
    expect(interfaceSchema.parse(undefined).runningChatRename).toBe(true);
  });
  it('lets a deployment opt out of running rename explicitly', () => {
    expect(interfaceSchema.parse({ runningChatRename: false }).runningChatRename).toBe(false);
  });
  it('fails closed when an old replica omits the version or the operator leaves the fence off', () => {
    expect(supportsConversationTitleOwnership(undefined)).toBe(false);
    expect(supportsConversationTitleOwnership({ interface: { runningChatRename: true } })).toBe(
      false,
    );
    expect(supportsConversationTitleOwnership({ conversationTitleOwnershipVersion: 1 })).toBe(
      false,
    );
    expect(
      supportsConversationTitleOwnership({
        conversationTitleOwnershipVersion: 1,
        interface: { runningChatRename: true },
      }),
    ).toBe(true);
  });
});

describe('MCP server contact interface option', () => {
  it('leaves contact display unset by default', () => {
    expect(interfaceSchema.parse({}).mcpServers?.contacts).toBeUndefined();
    expect(
      interfaceSchema.parse({ mcpServers: { use: true } }).mcpServers?.contacts,
    ).toBeUndefined();
  });

  it('lets a deployment enable contact display under mcpServers', () => {
    expect(interfaceSchema.parse({ mcpServers: { contacts: true } }).mcpServers?.contacts).toBe(
      true,
    );
  });
});

describe('workspace admission configuration', () => {
  it('preserves absent defaults and resolves an explicit admission policy', () => {
    expect(codeEnvironmentUserConfigSchema.parse({})).toEqual({});
    expect(codeEnvironmentUserConfigSchema.parse({ admission: {} }).admission).toEqual({
      initialDelayMs: 1_000,
      maxDelayMs: 30_000,
      multiplier: 1,
      jitterRatio: 0,
    });
    expect(
      codeEnvironmentUserConfigSchema.parse({
        admission: { queueWaitMs: 180_000, multiplier: 2, jitterRatio: 0.2 },
        limits: { maxRequestTimeoutMs: 220_000, maxRunTimeoutMs: 400_000 },
      }),
    ).toMatchObject({
      admission: { queueWaitMs: 180_000, multiplier: 2, jitterRatio: 0.2 },
      limits: { maxRequestTimeoutMs: 220_000, maxRunTimeoutMs: 400_000 },
    });
  });

  it.each([
    { queueWaitMs: 0 },
    { queueWaitMs: 300_001 },
    { initialDelayMs: 99 },
    { initialDelayMs: 2_000, maxDelayMs: 1_000 },
    { multiplier: 0 },
    { jitterRatio: -0.1 },
    { jitterRatio: 1.1 },
    { maxDelayMs: Infinity },
    { queueWaitMs: 1.5 },
    { resubmissionWindowMs: -1 },
    { resubmissionWindowMs: 60_001 },
    { resubmissionWindowMs: 1.5 },
    { unexpected: true },
  ])('rejects an invalid policy %j', (admission) => {
    expect(codeEnvironmentUserConfigSchema.safeParse({ admission }).success).toBe(false);
  });

  it.each([0, 20_500, 60_000])('accepts a resubmission window of %i ms', (resubmissionWindowMs) => {
    expect(
      codeEnvironmentUserConfigSchema.parse({ admission: { resubmissionWindowMs } }).admission,
    ).toMatchObject({ resubmissionWindowMs });
  });

  it.each([0, 1, -1, 1.5, 20_000, 610_001, Infinity])(
    'rejects an invalid run deadline %s',
    (maxRunTimeoutMs) => {
      expect(
        codeEnvironmentUserConfigSchema.safeParse({ limits: { maxRunTimeoutMs } }).success,
      ).toBe(false);
    },
  );
});

describe('GitHub comparison configuration', () => {
  it('keeps outbound comparison disabled unless explicitly enabled', () => {
    expect(configSchema.parse({ version: '1.0' }).githubCompare).toBeUndefined();
    expect(configSchema.parse({ version: '1.0', githubCompare: {} }).githubCompare).toEqual({
      enabled: false,
      timeoutMs: 10000,
    });
    expect(
      configSchema.parse({ version: '1.0', githubCompare: { enabled: true, timeoutMs: 2000 } })
        .githubCompare,
    ).toEqual({
      enabled: true,
      timeoutMs: 2000,
    });
  });
  it.each([0, -1, 30001, 1.5, '10000'])('rejects invalid timeout %p', (timeoutMs) => {
    expect(configSchema.safeParse({ version: '1.0', githubCompare: { timeoutMs } }).success).toBe(
      false,
    );
  });
  it('rejects unknown comparison settings', () => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        githubCompare: { enabled: true, baseURL: 'https://other.test' },
      }).success,
    ).toBe(false);
  });
});

describe('agent recursion limits', () => {
  it.each(['recursionLimit', 'maxRecursionLimit'])(
    '%s takes a whole number of at least 1',
    (field) => {
      for (const value of [1, 50, 500]) {
        expect(agentsEndpointSchema.safeParse({ [field]: value }).success).toBe(true);
      }
      for (const value of [0, -5, 2.5, 0.5]) {
        expect(agentsEndpointSchema.safeParse({ [field]: value }).success).toBe(false);
      }
      expect(agentsEndpointSchema.parse({})[field as 'recursionLimit']).toBeUndefined();
    },
  );
});

describe('DEPLOYMENT_ONLY_CONFIG_PATHS', () => {
  type Node = { _def: { innerType?: Node; schema?: Node; out?: Node }; shape?: unknown };

  /** The output object beneath optional, default and preprocessing wrappers. */
  function unwrap(node: Node): Node {
    let current = node;
    let inner = current._def.innerType ?? current._def.schema ?? current._def.out;
    while (inner) {
      current = inner;
      inner = current._def.innerType ?? current._def.schema ?? current._def.out;
    }
    return current;
  }

  function hasSchemaPath(path: string): boolean {
    let node: Node | undefined = configSchema as unknown as Node;
    for (const segment of path.split('.')) {
      const shape: Record<string, Node> | undefined = node
        ? (unwrap(node).shape as Record<string, Node> | undefined)
        : undefined;
      node = shape?.[segment];
      if (!node) {
        return false;
      }
    }
    return true;
  }

  it('names fields configSchema defines', () => {
    const paths = Object.keys(DEPLOYMENT_ONLY_CONFIG_PATHS);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !hasSchemaPath(path))).toEqual([]);
  });

  it('declares the tool filters deployment-only', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS).toMatchObject({
      includedTools: 'operator',
      filteredTools: 'operator',
      'endpoints.agents.toolApproval.hooks': 'operator',
      cache: 'unused',
    });
  });

  it('keeps the process-wide stack limit deployment-only', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['telemetry.stackTraceLimit']).toBe('operator');
  });

  it('declares the settings read from librechat.yaml itself or only at startup', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS).toMatchObject({
      'telemetry.rum': 'operator',
      clientLimits: 'operator',
      conversationList: 'operator',
      passwordHashing: 'startup',
      'endpoints.agents.eventDriven': 'startup',
      'interface.colorModeFromUrl': 'startup',
      'fileConfig.skills.deletionCleanupConcurrency': 'operator',
      'fileConfig.remoteDocumentOrigins': 'operator',
      'endpoints.agents.managementApi': 'operator',
    });
  });

  it('keeps the initial administrator lease settings deployment-only and bounded', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['registration.bootstrap']).toBe('operator');
    expect(
      configSchema.parse({ version: '1.3.18', registration: { bootstrap: {} } }).registration
        .bootstrap,
    ).toEqual({
      waitMs: 12_000,
      indexBuildWaitMs: 8_000,
    });
    expect(
      configSchema.safeParse({ version: '1.3.18', registration: { bootstrap: { waitMs: 60_001 } } })
        .success,
    ).toBe(false);
  });

  it('overlaps neither the base-only sections nor the base-only paths', () => {
    const baseOnly = new Set<string>([...BASE_ONLY_CONFIG_SECTIONS, ...BASE_ONLY_CONFIG_PATHS]);
    for (const path of Object.keys(DEPLOYMENT_ONLY_CONFIG_PATHS)) {
      const segments = path.split('.');
      const prefixes = segments.map((_, index) => segments.slice(0, index + 1).join('.'));
      expect(prefixes.filter((prefix) => baseOnly.has(prefix))).toEqual([]);
    }
  });
});

describe('idle polling configuration', () => {
  const parse = (idlePolling: unknown) =>
    configSchema.safeParse({
      version: '1.3.19',
      endpoints: { agents: { eventDriven: { idlePolling } } },
    });

  it('leaves the deployment-wide ceiling unset, and every loop on its own default, when absent', () => {
    expect(
      parse({}).data?.endpoints?.agents?.eventDriven?.idlePolling?.maxIntervalMs,
    ).toBeUndefined();
    expect(configSchema.parse({ version: '1.3.19' }).endpoints?.agents).toBeUndefined();
  });

  it.each([1_000, 900_000, MAX_IDLE_POLLING_INTERVAL_MS])(
    'accepts a deployment-wide ceiling of %s ms',
    (maxIntervalMs) => {
      expect(
        parse({ maxIntervalMs }).data?.endpoints?.agents?.eventDriven?.idlePolling?.maxIntervalMs,
      ).toBe(maxIntervalMs);
    },
  );

  it.each([
    ['below one second', { maxIntervalMs: 999 }],
    ['above one hour', { maxIntervalMs: MAX_IDLE_POLLING_INTERVAL_MS + 1 }],
    ['fractional', { maxIntervalMs: 1500.5 }],
    ['not a number', { maxIntervalMs: '15m' }],
  ])('rejects a ceiling that is %s', (_name, idlePolling) => {
    expect(parse(idlePolling).success).toBe(false);
  });

  it('allows up to about one hour, and keeps the per-feature caps on their own defaults', () => {
    expect(MAX_IDLE_POLLING_INTERVAL_MS).toBe(3_600_000);
    expect(
      parse({ maxIntervalMs: 900_000 }).data?.endpoints?.agents?.eventDriven?.idlePolling,
    ).toMatchObject({
      maxIntervalMs: 900_000,
      queuedTurnMaxIntervalMs: 120_000,
      maintenanceMaxIntervalMs: 120_000,
    });
  });
});

describe('Permission principal concurrency', () => {
  it('accepts bounded permission lookup concurrency', () => {
    expect(
      configSchema.parse({ version: '1.3.5', concurrency: { permissionPrincipalLookups: 2 } })
        .concurrency?.permissionPrincipalLookups,
    ).toBe(2);
  });
  it.each([0, 33, 1.5])(
    'rejects invalid principal concurrency: %s',
    (permissionPrincipalLookups) => {
      expect(
        configSchema.safeParse({ version: '1.3.5', concurrency: { permissionPrincipalLookups } })
          .success,
      ).toBe(false);
    },
  );
});

describe('directory verification deadline configuration', () => {
  it('preserves an explicitly configured directory budget', () => {
    expect(
      configSchema.parse({ version: '1.3.5', timeouts: { directoryMs: 50 } }).timeouts?.directoryMs,
    ).toBe(50);
  });
  it.each([0, -1, 1.5, 2147483648])('rejects unsafe directory budget %s', (directoryMs) => {
    expect(configSchema.safeParse({ version: '1.3.5', timeouts: { directoryMs } }).success).toBe(
      false,
    );
  });
});

describe('channel storage work limit', () => {
  it('preserves the claim default and exposes an operator override through YAML config', () => {
    expect(agentsEndpointSchema.parse({ channels: {} }).channels?.claimBatchSize).toBe(25);
    expect(
      configSchema.parse({
        version: '1.3.17',
        endpoints: { agents: { channels: { claimBatchSize: 60 } } },
      }).endpoints?.agents?.channels?.claimBatchSize,
    ).toBe(60);
  });
  it.each([0, 101, 1.5, '25'])('rejects invalid claim batch %s', (claimBatchSize) => {
    expect(agentsEndpointSchema.safeParse({ channels: { claimBatchSize } }).success).toBe(false);
  });
});

describe('channel link listing configuration', () => {
  it('defaults page and summary bounds when links is absent', () => {
    expect(agentsEndpointSchema.parse({ channels: {} }).channels?.links).toEqual({
      pageSize: 20,
      summaryScanLimit: 200,
      snapshotLimit: 10_000,
    });
  });
  it.each([{ pageSize: 51 }, { summaryScanLimit: 0 }, { extra: true }])(
    'rejects invalid link bounds %p',
    (links) => {
      expect(agentsEndpointSchema.safeParse({ channels: { links } }).success).toBe(false);
    },
  );
});

describe('channel erasure configuration', () => {
  it('defaults cleanup batches and exposes a deployment override', () => {
    expect(agentsEndpointSchema.parse({ channels: {} }).channels?.erasureBatchSize).toBe(250);
    expect(
      configSchema.parse({
        version: '1.3.17',
        endpoints: { agents: { channels: { erasureBatchSize: 12 } } },
      }).endpoints?.agents?.channels?.erasureBatchSize,
    ).toBe(12);
  });
  it.each([0, 1001, 1.5, '250'])('rejects invalid erasure batch %s', (erasureBatchSize) => {
    expect(agentsEndpointSchema.safeParse({ channels: { erasureBatchSize } }).success).toBe(false);
  });
});

describe('complete channel operator configuration', () => {
  it('owns gateway feature and signature policy with behavior-preserving defaults', () => {
    expect(agentsEndpointSchema.parse({ channels: {} }).channels).toMatchObject({
      transport: 'socket_mode',
      nativeSessions: true,
      lifecycleReactions: false,
      signatureToleranceSeconds: 300,
      socketReconnectDelayMs: 5000,
      workerConcurrency: 16,
    });
    expect(
      configSchema.parse({
        version: '1.2.1',
        endpoints: {
          agents: {
            channels: {
              enabled: true,
              transport: 'webhook',
              nativeSessions: false,
              lifecycleReactions: true,
              signatureToleranceSeconds: 60,
              socketReconnectDelayMs: 100,
              workerConcurrency: 1,
            },
          },
        },
      }).endpoints?.agents?.channels,
    ).toMatchObject({
      transport: 'webhook',
      nativeSessions: false,
      lifecycleReactions: true,
      signatureToleranceSeconds: 60,
      socketReconnectDelayMs: 100,
      workerConcurrency: 1,
    });
  });
  it('reads the gateway policy of a server that does not send its worker concurrency', () => {
    const { workerConcurrency: _, ...older } = DEFAULT_CHANNEL_GATEWAY_POLICY;
    expect(channelGatewayWirePolicySchema.parse({ ...older, version: 1 }).workerConcurrency).toBe(
      16,
    );
  });
  it.each([
    { socketReconnectDelayMs: 99 },
    { socketReconnectDelayMs: 60001 },
    { socketReconnectDelayMs: 100.5 },
    { socketReconnectDelayMs: '5000' },
    { workerConcurrency: 0 },
    { workerConcurrency: 65 },
    { workerConcurrency: 1.5 },
    { nativeSessions: 'true' },
    { lifecycleReactions: 'false' },
    { signatureToleranceSeconds: 0 },
    { signatureToleranceSeconds: 301 },
    { signatureToleranceSeconds: 1.5 },
  ])('rejects malformed shared gateway policy %p', (channels) => {
    expect(agentsEndpointSchema.safeParse({ channels }).success).toBe(false);
  });
  it('opts shared Slack message webhooks in explicitly', () => {
    const parse = (slackApp: object) =>
      agentsEndpointSchema.parse({ channels: { slackApp } }).channels?.slackApp;
    expect(parse({})?.messageAdapter).toBe(false);
    expect(parse({ messageAdapter: true })?.messageAdapter).toBe(true);
    expect(() => parse({ messageAdapter: 'true' })).toThrow();
  });
  it('keeps channel execution disabled by default and accepts explicit enablement with runtime limits', () => {
    expect(agentsEndpointSchema.parse({ channels: {} }).channels?.enabled).toBe(false);
    const parsed = configSchema.parse({
      version: '1.2.1',
      endpoints: {
        agents: {
          channels: {
            enabled: true,
            transport: 'webhook',
            gatewayUrl: 'https://gateway.example',
            cleanup: { batchSize: 12 },
            ticketLifetimeMs: 180000,
            artifactAnswerFileThresholdBytes: 8192,
          },
        },
      },
    });
    expect(parsed.endpoints?.agents?.channels).toMatchObject({
      enabled: true,
      transport: 'webhook',
      gatewayUrl: 'https://gateway.example',
      cleanup: { batchSize: 12 },
      ticketLifetimeMs: 180000,
      artifactAnswerFileThresholdBytes: 8192,
    });
  });
  it.each([{ artifactMaxBytes: 50 * 1024 * 1024 + 1 }, { ticketLifetimeMs: 0 }, { batchSize: 12 }])(
    'rejects invalid or unknown runtime configuration %p',
    (channels) => {
      expect(
        agentsEndpointSchema.safeParse({ channels: { enabled: true, ...channels } }).success,
      ).toBe(false);
    },
  );
});

describe('remote SDK runtime configuration', () => {
  it('keeps native file reads opt-in and bounds process budgets', () => {
    expect(agentsEndpointSchema.parse({}).sdkHostFiles).toBeUndefined();
    const parsed = agentsEndpointSchema.parse({
      sdkHostFiles: {},
      sdkRuntimes: {
        runtime: {
          remote: { url: 'wss://runtime.example/sdk', secret: 'secret', hostFiles: true },
        },
      },
    });
    expect(parsed.sdkHostFiles?.maxChunkBytes).toBe(262144);
    expect(parsed.sdkRuntimes?.runtime).toMatchObject({ remote: { hostFiles: true } });
    for (const field of Object.keys(parsed.sdkHostFiles!)) {
      for (const value of [0, -1, Number.MAX_SAFE_INTEGER])
        expect(agentsEndpointSchema.safeParse({ sdkHostFiles: { [field]: value } }).success).toBe(
          false,
        );
    }
    expect(agentsEndpointSchema.safeParse({ sdkHostFiles: { unknown: true } }).success).toBe(false);
  });
  it('opts into builder models with bounded process-wide admission', () => {
    expect(agentsEndpointSchema.parse({}).sdkHostModels).toBeUndefined();
    const result = agentsEndpointSchema.parse({
      sdkHostModels: {},
      sdkRuntimes: {
        runtime: {
          remote: { url: 'wss://runtime.example/sdk', secret: 'secret', hostModel: true },
        },
      },
    });
    expect(result.sdkHostModels).toEqual({
      maxConcurrentCalls: 32,
      maxAdmissionEntries: 4096,
      maxBufferedRequestBytes: 67108864,
      timeoutMs: 60000,
      maxRequestBytes: 4194304,
      maxResponseBytes: 4194304,
    });
    expect(result.sdkRuntimes?.runtime).toMatchObject({ remote: { hostModel: true } });
    for (const field of Object.keys(result.sdkHostModels!)) {
      expect(agentsEndpointSchema.safeParse({ sdkHostModels: { [field]: 0 } }).success).toBe(false);
      expect(
        agentsEndpointSchema.safeParse({ sdkHostModels: { [field]: Number.MAX_SAFE_INTEGER } })
          .success,
      ).toBe(false);
    }
    expect(agentsEndpointSchema.safeParse({ sdkHostModels: { unknown: true } }).success).toBe(
      false,
    );
  });
  it('keeps module registrations and supplies remote transport defaults', () => {
    const result = agentsEndpointSchema.parse({
      sdkRuntimes: {
        local: { module: './local.cjs' },
        remote: { remote: { url: 'wss://runtime.example/sdk', secret: '${SDK_RUNTIME_SECRET}' } },
      },
    });
    expect(result?.sdkRuntimes?.local).toEqual({ module: './local.cjs', roles: ['ADMIN'] });
    expect(result?.sdkRuntimes?.remote).toEqual({
      roles: ['ADMIN'],
      remote: {
        url: 'wss://runtime.example/sdk',
        secret: '${SDK_RUNTIME_SECRET}',
        connectTimeoutMs: 10000,
        rpcTimeoutMs: 60000,
        maxFrameBytes: 1048576,
        maxBufferedBytes: 4194304,
        maxRunMs: 600000,
      },
    });
  });
  it('enables recovery explicitly with bounded defaults', () => {
    const remote = (recovery: unknown) => ({
      sdkRuntimes: {
        test: { remote: { url: 'wss://runtime.example/sdk', secret: 'secret', recovery } },
      },
    });
    const registration = agentsEndpointSchema.parse(remote({}))?.sdkRuntimes?.test;
    expect(
      registration && 'remote' in registration ? registration.remote.recovery : undefined,
    ).toEqual({
      maxDisconnectMs: 15000,
      retryDelayMs: 250,
      maxJournalBytes: 67108864,
    });
    const routed = agentsEndpointSchema.parse(
      remote({ routes: { 'worker-a': 'wss://worker-a.internal/sdk' } }),
    )?.sdkRuntimes?.test;
    expect(routed && 'remote' in routed ? routed.remote.recovery?.routes : undefined).toEqual({
      'worker-a': 'wss://worker-a.internal/sdk',
    });
    for (const recovery of [
      { routes: { 'worker-a': 'https://worker-a.internal/sdk' } },
      { maxDisconnectMs: 0 },
      { maxDisconnectMs: 60000 },
      { retryDelayMs: -1 },
      { maxJournalBytes: 0 },
      { unknown: true },
    ])
      expect(agentsEndpointSchema.safeParse(remote(recovery)).success).toBe(false);
  });
  it.each([
    { module: './local.cjs', remote: { url: 'wss://runtime.example/sdk', secret: 'secret' } },
    { remote: { url: 'https://runtime.example/sdk', secret: 'secret' } },
    { remote: { url: 'wss://runtime.example/sdk', secret: 'secret', maxFrameBytes: 0 } },
  ])('rejects ambiguous or invalid transport registrations', (registration) => {
    expect(agentsEndpointSchema.safeParse({ sdkRuntimes: { invalid: registration } }).success).toBe(
      false,
    );
  });
});

describe('telemetry.productTracking', () => {
  it('defaults an explicit empty policy to off and leaves absent telemetry unchanged', () => {
    expect(configSchema.parse({ version: '1.3.18' }).telemetry).toBeUndefined();
    expect(telemetrySchema.parse({ productTracking: {} }).productTracking).toEqual({
      enabled: false,
    });
  });

  it.each([false, true])('accepts explicit enabled: %p', (enabled) => {
    expect(telemetrySchema.parse({ productTracking: { enabled } }).productTracking).toEqual({
      enabled,
    });
  });

  it.each([{ enabled: 'true' }, { enable: true }])(
    'rejects invalid policy %p',
    (productTracking) => {
      expect(telemetrySchema.safeParse({ productTracking }).success).toBe(false);
    },
  );

  it('holds the whole policy at the deployment boundary', () => {
    expect(DEPLOYMENT_ONLY_CONFIG_PATHS['telemetry.productTracking']).toBe('operator');
  });
});

describe('two-factor credential lifetimes', () => {
  it('defaults omitted lifetimes independently @scenario:defaults', () => {
    const defaults = {
      setupTtlSeconds: 600,
      acknowledgementTtlSeconds: 300,
      finalizationTtlSeconds: 300,
      loginChallengeTtlSeconds: 300,
      externalSignIn: true,
    };
    expect(configSchema.parse({ version: '1' }).twoFactor).toEqual(defaults);
    expect(
      configSchema.parse({ version: '1', twoFactor: { setupTtlSeconds: 25 } }).twoFactor,
    ).toEqual({ ...defaults, setupTtlSeconds: 25 });
    expect(
      configSchema.parse({ version: '1', twoFactor: { externalSignIn: false } }).twoFactor,
    ).toEqual({ ...defaults, externalSignIn: false });
  });

  it.each([
    'setupTtlSeconds',
    'acknowledgementTtlSeconds',
    'finalizationTtlSeconds',
    'loginChallengeTtlSeconds',
  ])('rejects invalid values for %s @scenario:invalid', (key) => {
    for (const value of [0, -1, 1.5, '300']) {
      expect(configSchema.safeParse({ version: '1', twoFactor: { [key]: value } }).success).toBe(
        false,
      );
    }
  });
});

describe('custom endpoint freeOfCharge schema', () => {
  const baseEndpoint = {
    name: 'LocalOllama',
    apiKey: 'ollama',
    baseURL: 'http://localhost:11434/v1',
    models: { default: ['llama3'] },
  };

  it('accepts freeOfCharge when true, false, or omitted', () => {
    expect(endpointSchema.parse({ ...baseEndpoint, freeOfCharge: true }).freeOfCharge).toBe(true);
    expect(endpointSchema.parse({ ...baseEndpoint, freeOfCharge: false }).freeOfCharge).toBe(false);
    expect(endpointSchema.parse(baseEndpoint).freeOfCharge).toBeUndefined();
  });

  it('rejects non-boolean freeOfCharge values', () => {
    for (const invalid of ['true', 1, null]) {
      expect(endpointSchema.safeParse({ ...baseEndpoint, freeOfCharge: invalid }).success).toBe(
        false,
      );
    }
  });
});

describe('custom endpoint bearerAuth schema', () => {
  const baseEndpoint = {
    name: 'Claude-Gateway',
    provider: 'anthropic' as const,
    apiKey: 'user_provided',
    baseURL: 'https://gateway.example.com',
    models: { default: ['claude-sonnet-4-5'] },
  };

  it('accepts bearerAuth when true, false, or omitted', () => {
    expect(endpointSchema.parse({ ...baseEndpoint, bearerAuth: true }).bearerAuth).toBe(true);
    expect(endpointSchema.parse({ ...baseEndpoint, bearerAuth: false }).bearerAuth).toBe(false);
    expect(endpointSchema.parse(baseEndpoint).bearerAuth).toBeUndefined();
  });

  it('rejects non-boolean bearerAuth values', () => {
    for (const invalid of ['bearer', 'true', 1, null]) {
      expect(endpointSchema.safeParse({ ...baseEndpoint, bearerAuth: invalid }).success).toBe(
        false,
      );
    }
  });
});

describe('speech.stt.openai schema', () => {
  const baseOpenAI = {
    apiKey: 'sk-test',
    model: 'whisper-1',
  };

  const parseOpenAI = (overrides: Record<string, unknown> = {}) =>
    configSchema.safeParse({
      version: '1.0',
      speech: {
        stt: {
          openai: { ...baseOpenAI, ...overrides },
        },
      },
    });

  it.each([undefined, null])(
    'rejects missing or null model %p when a custom URL is set',
    (model) => {
      expect(parseOpenAI({ model }).success).toBe(true);
      expect(parseOpenAI({ model, url: '' }).success).toBe(true);
      const result = parseOpenAI({ model, url: 'http://localhost:8000/v1/audio/transcriptions' });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({
        path: ['speech', 'stt', 'openai', 'model'],
        message: expect.stringContaining('speech.stt.openai.url'),
      });
    },
  );

  it.each(['', '   '])('allows string model %p with or without a custom URL', (model) => {
    expect(parseOpenAI({ model }).success).toBe(true);
    const result = parseOpenAI({ model, url: 'http://localhost:8000/v1/audio/transcriptions' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.speech?.stt?.openai?.model).toBe(model);
    }
  });

  it('refuses omitted apiKey when url is omitted or blank on speech.stt.openai and speech.tts.openai', () => {
    for (const url of [undefined, '', '   ']) {
      const sttResult = configSchema.safeParse({
        version: '1.0',
        speech: {
          stt: {
            openai: {
              ...(url !== undefined && { url }),
              model: 'whisper-1',
            },
          },
        },
      });
      expect(sttResult.success).toBe(false);
      expect(sttResult.error?.issues[0]).toMatchObject({
        path: ['speech', 'stt', 'openai', 'apiKey'],
        message: expect.stringContaining('speech.stt.openai.apiKey'),
      });
      expect(sttResult.error?.issues[0]?.message).toContain('url');

      const ttsResult = configSchema.safeParse({
        version: '1.0',
        speech: {
          tts: {
            openai: {
              ...(url !== undefined && { url }),
              model: 'tts-1',
              voices: ['alloy'],
            },
          },
        },
      });
      expect(ttsResult.success).toBe(false);
      expect(ttsResult.error?.issues[0]).toMatchObject({
        path: ['speech', 'tts', 'openai', 'apiKey'],
        message: expect.stringContaining('speech.tts.openai.apiKey'),
      });
      expect(ttsResult.error?.issues[0]?.message).toContain('url');
    }
  });

  it('accepts empty-string apiKey without url on speech.stt.openai and speech.tts.openai', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      speech: {
        stt: {
          openai: {
            apiKey: '',
            model: 'whisper-1',
          },
        },
        tts: {
          openai: {
            apiKey: '',
            model: 'tts-1',
            voices: ['alloy'],
          },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts omitted apiKey on speech.stt.openai, speech.tts.openai, and speech.tts.localai while keeping Azure and ElevenLabs required', () => {
    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: {
          stt: {
            openai: {
              url: 'http://localhost:8000/v1/audio/transcriptions',
              model: 'whisper-1',
            },
          },
          tts: {
            openai: {
              url: 'http://localhost:8020/v1/audio/speech',
              model: 'tts-1',
              voices: ['alloy'],
            },
            localai: {
              url: 'http://localhost:8080/tts',
              voices: ['en'],
              backend: 'piper',
            },
          },
        },
      }).success,
    ).toBe(true);

    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: {
          stt: {
            azureOpenAI: {
              instanceName: 'inst',
              deploymentName: 'dep',
              apiVersion: '2024-02-01',
            },
          },
        },
      }).success,
    ).toBe(false);

    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: {
          tts: {
            azureOpenAI: {
              instanceName: 'inst',
              deploymentName: 'dep',
              apiVersion: '2024-02-01',
              model: 'tts-1',
              voices: ['alloy'],
            },
          },
        },
      }).success,
    ).toBe(false);

    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: {
          tts: {
            elevenlabs: {
              model: 'eleven_monolingual_v1',
              voices: ['Rachel'],
            },
          },
        },
      }).success,
    ).toBe(false);
  });

  it('works without optional language and extraParams fields', () => {
    const result = parseOpenAI();
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.speech?.stt?.openai?.language).toBeUndefined();
      expect(result.data.speech?.stt?.openai?.extraParams).toBeUndefined();
    }
  });

  it.each(['pl', 'en', 'en-us', 'en-US', 'EN-US', 'pt-br', 'zh-CN'])(
    'accepts valid language code %p',
    (language) => {
      const result = parseOpenAI({ language });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.speech?.stt?.openai?.language).toBe(language);
      }
    },
  );

  it.each(['', ' ', 'Polish', 'xyz123', 'e', 'en_US', 'en-USA', 'en-US-x', '12'])(
    'rejects invalid language code %p',
    (language) => {
      expect(parseOpenAI({ language }).success).toBe(false);
    },
  );

  it('accepts primitive string, finite number, and boolean extraParams including falsy values', () => {
    const extraParams = {
      vad_filter: true,
      word_timestamps: false,
      beam_size: 5,
      temperature: 0,
      prompt: '',
      hotwords: 'LibreChat',
    };
    const result = parseOpenAI({ extraParams });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.speech?.stt?.openai?.extraParams).toEqual(extraParams);
    }
  });

  it.each([
    { desc: 'null value', extraParams: { bad: null } },
    { desc: 'nested object', extraParams: { nested: { a: 1 } } },
    { desc: 'array value', extraParams: { list: ['a'] } },
    { desc: 'Infinity value', extraParams: { temp: Number.POSITIVE_INFINITY } },
    { desc: 'NaN value', extraParams: { temp: Number.NaN } },
    { desc: 'empty key', extraParams: { '': 'value' } },
  ])('rejects extraParams with $desc', ({ extraParams }) => {
    expect(parseOpenAI({ extraParams }).success).toBe(false);
  });

  it.each([
    'file',
    'model',
    'language',
    'languages',
    'languages[]',
    ' language ',
    'stream',
    'response_format',
    'constructor',
    'prototype',
  ])('rejects reserved extraParams key %p', (key) => {
    expect(parseOpenAI({ extraParams: { [key]: 'bad', vad_filter: true } }).success).toBe(false);
  });

  it('strips __proto__ as an own key in extraParams without polluting Object.prototype', () => {
    const extraParams = JSON.parse('{"__proto__":"bad","vad_filter":true}');
    const result = parseOpenAI({ extraParams });
    expect(result.success).toBe(true);
    if (result.success) {
      const parsed = result.data.speech?.stt?.openai?.extraParams;
      expect(parsed).toEqual({ vad_filter: true });
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
    }
  });

  it('does not include language or extraParams on azureOpenAI schema', () => {
    const result = configSchema.safeParse({
      version: '1.0',
      speech: {
        stt: {
          azureOpenAI: {
            instanceName: 'inst',
            apiKey: 'sk-test',
            deploymentName: 'dep',
            apiVersion: '2024-02-01',
            language: 'pl',
            extraParams: { vad_filter: true },
          },
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.speech?.stt?.azureOpenAI).not.toHaveProperty('language');
      expect(result.data.speech?.stt?.azureOpenAI).not.toHaveProperty('extraParams');
    }
  });
});

describe('speech openai headers schema', () => {
  const baseTTS = {
    apiKey: 'sk-test',
    model: 'tts-1',
    voices: ['alloy'],
  };
  const baseSTT = {
    apiKey: 'sk-test',
    model: 'whisper-1',
  };

  it('accepts optional string headers on speech.tts.openai and speech.stt.openai', () => {
    const headers = { 'x-litellm-end-user-id': '{{LIBRECHAT_USER_EMAIL}}' };
    const result = configSchema.safeParse({
      version: '1.0',
      speech: {
        tts: { openai: { ...baseTTS, headers } },
        stt: { openai: { ...baseSTT, headers } },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.speech?.tts?.openai?.headers).toEqual(headers);
      expect(result.data.speech?.stt?.openai?.headers).toEqual(headers);
    }
  });

  it('leaves headers undefined when omitted and rejects non-string header values', () => {
    const omitted = configSchema.safeParse({
      version: '1.0',
      speech: {
        tts: { openai: baseTTS },
        stt: { openai: baseSTT },
      },
    });
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.speech?.tts?.openai?.headers).toBeUndefined();
      expect(omitted.data.speech?.stt?.openai?.headers).toBeUndefined();
    }

    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: { tts: { openai: { ...baseTTS, headers: { 'x-num': 123 } } } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.0',
        speech: { stt: { openai: { ...baseSTT, headers: { 'x-num': 123 } } } },
      }).success,
    ).toBe(false);
  });
});

it('requires an explicit opt-in for session sends', () => {
  expect(agentsEndpointSchema.parse({}).sessionSend).toBe(false);
  expect(agentsEndpointSchema.parse({ sessionSend: true }).sessionSend).toBe(true);
});

describe('A2A runtime config', () => {
  const card = 'https://agent.example/.well-known/agent-card.json';
  const parse = (a2a: object) =>
    agentsEndpointSchema.safeParse({ sdkRuntimes: { travel: { a2a: { card, ...a2a } } } });

  it('fills in every limit and leaves everything optional off', () => {
    const { data } = parse({});
    expect(data?.sdkRuntimes?.travel).toEqual({
      roles: ['ADMIN'],
      a2a: {
        card,
        auth: { type: 'none' },
        binding: 'auto',
        allowedOrigins: [],
        allowInsecureHttp: false,
        sendFiles: false,
        fetchArtifactUrls: false,
        historyTurns: 0,
        cardTtlMs: 300_000,
        checkTimeoutMs: 5_000,
        checkRetryMs: 15_000,
        connectTimeoutMs: 10_000,
        rpcTimeoutMs: 60_000,
        idleTimeoutMs: 120_000,
        maxDisconnectMs: 15_000,
        maxRunMs: 600_000,
        maxConcurrentRuns: 32,
        maxMessageBytes: 1_048_576,
        maxArtifactBytes: 4_194_304,
        maxFileBytes: 20_971_520,
        showSteps: true,
        maxSteps: 200,
        maxStepBytes: 16_384,
      },
    });
  });

  it.each([
    [{ card: 'file:///etc/passwd' }],
    [{ auth: { type: 'bearer' } }],
    [{ auth: { type: 'apiKey', secret: 'x', header: 'Bad Header' } }],
    [{ binding: 'GRPC' }],
    [{ trustedKeys: { keys: [] } }],
    [{ maxDisconnectMs: 5000, idleTimeoutMs: 5000 }],
    [{ unknown: true }],
    [{ card: 'http://agent.example/card.json' }],
    [{ card: 'http://localhost.agent.example/card.json' }],
    [{ card: 'http://agent:8000/card.json', allowedAddresses: ['agent:8000'] }],
    [{ card: 'https://user:pass@agent.example/card.json' }],
    [{ card: 'https://agent.example/card.json?key=secret' }],
    [{ allowedOrigins: ['http://agent.example'] }],
    [{ trustedKeys: 'http://agent.example/jwks.json' }],
    [{ card: 'http://agent.example/card.json', allowInsecureHttp: true }],
    [{ trustedKeys: 'http://keys:80/jwks.json', allowInsecureHttp: true }],
  ])('refuses %j', (a2a) => {
    expect(parse(a2a).success).toBe(false);
  });

  it.each([
    [{ card: 'http://localhost:8000/card.json' }],
    [{ card: 'http://127.0.0.1:8000/card.json', allowedOrigins: ['http://[::1]:8001'] }],
    [
      {
        card: 'http://agent:8000/card.json',
        allowedOrigins: ['http://10.0.0.9'],
        trustedKeys: 'http://keys:80/jwks.json',
        allowedAddresses: ['agent:8000', '10.0.0.9:80', 'keys:80'],
        allowInsecureHttp: true,
      },
    ],
  ])('allows plain HTTP on this machine, and inside a network when told to: %j', (a2a) => {
    expect(parse(a2a).success).toBe(true);
  });

  it('changes nothing for a config without such a runtime', () => {
    const sdkRuntimes = {
      local: { module: './local.cjs' },
      worker: { remote: { url: 'wss://worker/sdk', secret: 'secret' } },
    };
    const parsed = agentsEndpointSchema.parse({ sdkRuntimes });
    expect(JSON.stringify(agentsEndpointSchema.parse({}))).not.toMatch(/a2a/i);
    expect(JSON.stringify(parsed)).not.toMatch(/a2a/i);
    expect(parsed?.sdkRuntimes?.local).toEqual({ module: './local.cjs', roles: ['ADMIN'] });
  });

  it('is one kind of runtime at a time', () => {
    const both = { module: './local.cjs', a2a: { card } };
    expect(agentsEndpointSchema.safeParse({ sdkRuntimes: { both } }).success).toBe(false);
  });
});

describe('A2A serving configuration', () => {
  const parse = (a2a: object) =>
    configSchema.safeParse({
      version: '1.3.19',
      endpoints: { agents: { remoteApi: { a2a } } },
    }).data?.endpoints?.agents?.remoteApi?.a2a;

  it('is off, with limits, until an operator turns it on', () => {
    expect(parse({})).toEqual({
      enabled: false,
      maxMessageBytes: 1_048_576,
      maxWaitMs: 60_000,
      maxStreamMs: 900_000,
      streamIntervalMs: 1_000,
      keepAliveMs: 15_000,
      maxStreams: 200,
      maxStreamsPerKey: 20,
    });
    expect(parse({ enabled: true, maxStreamsPerKey: 3 })).toMatchObject({
      enabled: true,
      maxStreamsPerKey: 3,
    });
    expect(parse({ maxStreamsPerKey: 0 })).toBeUndefined();
  });

  it('is set by librechat.yaml only', () => {
    expect(BASE_ONLY_CONFIG_PATHS).toContain('endpoints.agents.remoteApi.a2a');
  });
});

describe('endpoints.agents.host', () => {
  const host = {
    url: 'http://agent-host:3081',
    webUrl: 'http://librechat:3080',
    tokenFile: '/run/secrets/agent-host-token',
  };
  const parse = (value?: unknown) =>
    configSchema.safeParse({ version: '1.0', endpoints: { agents: { host: value } } });

  it('is optional and complete when it is set', () => {
    expect(parse().success).toBe(true);
    expect(parse(host).data?.endpoints?.agents?.host).toEqual({
      ...host,
      queueTimeoutMs: 30_000,
      tokenTimeoutMs: 60_000,
      ticketGraceMs: 3_600_000,
      programPingMs: 15_000,
      programIdleMs: 45_000,
      chargeAwayMs: 180_000,
      chargeFailedMs: 30_000,
      startWithinMinutes: 60,
    });
  });

  it.each([
    ['url', { ...host, url: 'agent-host' }],
    ['webUrl', { ...host, webUrl: undefined }],
    ['tokenFile', { ...host, tokenFile: '' }],
    ['queueTimeoutMs', { ...host, queueTimeoutMs: 0 }],
    ['tokenTimeoutMs', { ...host, tokenTimeoutMs: 0 }],
    ['ticketGraceMs', { ...host, ticketGraceMs: -1 }],
    ['programPingMs', { ...host, programPingMs: 0 }],
    ['programIdleMs', { ...host, programIdleMs: 0 }],
    ['chargeAwayMs', { ...host, chargeAwayMs: 300_001 }],
    ['chargeFailedMs', { ...host, chargeFailedMs: 300_001 }],
    ['an unknown field', { ...host, token: 'in the file by mistake' }],
  ])('is refused over %s', (_field, value) => {
    expect(parse(value).success).toBe(false);
  });
});
