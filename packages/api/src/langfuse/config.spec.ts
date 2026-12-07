import type { AppConfig } from '@librechat/data-schemas';

process.env.CREDS_KEY =
  process.env.CREDS_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const mockAgentsRuntime: {
  LANGFUSE_PRIVACY_ENFORCEMENT_SUPPORTED?: boolean;
  LANGFUSE_MASKED_PRIVACY_SUPPORTED?: boolean;
} = {
  LANGFUSE_PRIVACY_ENFORCEMENT_SUPPORTED: true,
};
jest.mock('@librechat/agents', () => mockAgentsRuntime);

const CENTRAL_EXPORT_ATTRIBUTE = 'librechat.langfuse.central_export.enabled';
const exportTelemetry = (plan: string, reason: string) => ({
  'librechat.langfuse.export_plan': plan,
  'librechat.langfuse.export_reason': reason,
  'librechat.tenant.id': 'tenant-1',
});
const envKeys = [
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_BASE_URL',
  'LANGFUSE_HOST',
  'LANGFUSE_BASEURL',
  'LANGFUSE_FANOUT_ENABLED',
  'LANGFUSE_FANOUT_COLLECTOR_URL',
  'LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED',
  'LANGFUSE_FANOUT_TENANT_DESTINATIONS',
  'LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED',
  'LANGFUSE_TRACING_ENABLED',
  'LANGFUSE_SAMPLE_RATE',
  'TENANT_ISOLATION_STRICT',
];

function clearEnv() {
  for (const key of envKeys) {
    delete process.env[key];
  }
}

describe('buildLangfuseConfig', () => {
  beforeEach(() => {
    clearEnv();
    process.env.TENANT_ISOLATION_STRICT = 'true';
  });

  afterEach(() => {
    clearEnv();
  });

  it('enables fanout only when both the toggle and collector URL are configured', async () => {
    const { isLangfuseFanoutEnabled } = await import('./config');

    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    expect(isLangfuseFanoutEnabled()).toBe(false);

    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = '   ';
    expect(isLangfuseFanoutEnabled()).toBe(false);

    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout:4318';
    expect(isLangfuseFanoutEnabled()).toBe(true);
  });

  it('uses a stored connection directly for every run in single-tenant mode', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-stored',
            secretKey: encryptV3('sk-stored'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-stored',
      secretKey: 'sk-stored',
      baseUrl: 'https://us.cloud.langfuse.com',
    });
  });

  it('stamps the configured trace identity and allowlisted metadata on the run config', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            trace: {
              userIdField: 'email',
              userMetadataFields: ['email', 'role', 'samlId'],
              conversationMetadataFields: ['conversationId', 'model', 'spec'],
            },
          },
        } as unknown as AppConfig,
        user: { id: 'user-1', email: 'alice@example.com', role: 'USER', username: 'alice' },
        traceContext: {
          conversationId: 'convo-1',
          model: 'gpt-5',
          modelLabel: 'Helper',
          spec: 'support',
        },
      }),
    ).toEqual({
      deterministicTraceId: true,
      userId: 'alice@example.com',
      metadata: {
        'librechat.user.email': 'alice@example.com',
        'librechat.user.role': 'USER',
        'librechat.conversation.id': 'convo-1',
        'librechat.model': 'gpt-5',
        'librechat.spec': 'support',
        'librechat.tenant.id': 'tenant-1',
      },
      tags: ['tenant:tenant-1'],
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://cloud.langfuse.com',
    });
  });

  it('exports neither user identity nor metadata until trace fields are configured', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        user: { id: 'user-1', email: 'alice@example.com', role: 'USER' },
        traceContext: { conversationId: 'convo-1', model: 'gpt-5', endpoint: 'agents' },
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://cloud.langfuse.com',
    });
  });

  it('prefers environment credentials in single-tenant mode', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://env.langfuse.example';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-stored',
            secretKey: encryptV3('sk-stored'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://env.langfuse.example',
    });
  });

  describe('for a chat on a PII-protected deployment', () => {
    const SUPPRESSED = { deterministicTraceId: true, enabled: false };
    const MASKED = {
      privacy: {
        mode: 'masked',
        mask: expect.any(Function),
        redactionText: '[CONTENT REDACTED]',
      },
      ignoreSuppression: true,
    };
    const pii = { action: 'audit' } as const;
    const protect = (langfuse: Record<string, unknown> = {}, messages: object = pii) =>
      ({ langfuse, filters: { messages: { pii: messages } } }) as unknown as AppConfig;

    /** The runtime's exports are read when the policy module loads, so each case loads it anew. */
    const runtime = (masks: boolean): void => {
      mockAgentsRuntime.LANGFUSE_MASKED_PRIVACY_SUPPORTED = masks ? true : undefined;
      jest.resetModules();
    };

    beforeEach(() => {
      runtime(true);
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
      process.env.LANGFUSE_SECRET_KEY = 'sk-env';
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    });

    afterEach(() => {
      runtime(false);
    });

    it('exports with the mask installed and the host suppression lifted', async () => {
      const { buildLangfuseConfig } = await import('./config');
      const input = { tenantId: 'tenant-1', runId: 'run-1' };

      const masked = buildLangfuseConfig({ ...input, appConfig: protect() });
      expect(masked).toMatchObject({ ...MASKED, baseUrl: 'http://collector-from-env:4318' });
      expect(masked).not.toHaveProperty('enabled');

      const ordinary = buildLangfuseConfig({ ...input, appConfig: undefined });
      expect(ordinary).toMatchObject({ baseUrl: 'http://collector-from-env:4318' });
      expect(ordinary).not.toHaveProperty('privacy');
      expect(ordinary).not.toHaveProperty('ignoreSuppression');
    });

    it('applies langfuse.trace.scope before masking', async () => {
      const { buildLangfuseConfig } = await import('./config');
      const input = { tenantId: 'tenant-1', runId: 'run-1' };
      const appConfig = protect({ trace: { scope: 'agents' } });

      const plain = buildLangfuseConfig({ ...input, agentId: 'ephemeral_abc', appConfig });
      expect(plain.enabled).toBe(false);
      expect(plain).not.toHaveProperty('baseUrl');

      const saved = buildLangfuseConfig({ ...input, agentId: 'agent_abc123', appConfig });
      expect(saved).toMatchObject({ ...MASKED, baseUrl: 'http://collector-from-env:4318' });
      expect(saved).not.toHaveProperty('enabled');
    });

    it('masks an output-protected run the same way', async () => {
      const { buildLangfuseConfig } = await import('./config');
      const assistantText = { action: 'block', customPatterns: [] };

      expect(
        buildLangfuseConfig({
          tenantId: 'tenant-1',
          runId: 'run-1',
          appConfig: {
            config: { outputProtection: { version: 1, assistantText } },
          } as unknown as AppConfig,
        }),
      ).toMatchObject(MASKED);
    });

    it('takes the redaction text from the privacy settings', async () => {
      const { buildLangfuseConfig } = await import('./config');

      expect(
        buildLangfuseConfig({
          tenantId: 'tenant-1',
          runId: 'run-1',
          appConfig: protect({ privacy: { redactionText: ' [private] ' } }),
        }),
      ).toMatchObject({ privacy: { mode: 'masked', redactionText: '[private]' } });
    });

    it.each([
      ['the deployment turns protected traces off', protect({ protectedTraces: { mode: 'off' } })],
      ['the mode is not one it knows', protect({ protectedTraces: { mode: 'everything' } })],
      ['privacy is metricsOnly', protect({ privacy: { mode: 'metricsOnly' } })],
      ['no PII pattern is active', protect({}, { ...pii, starterPatterns: [] })],
      [
        'a PII pattern does not compile',
        protect({}, { ...pii, customPatterns: [{ id: 'bad', label: 'bad', regex: '(unclosed' }] }),
      ],
      [
        'protection has no pattern of its own',
        { config: { outputProtection: { version: 1 } } } as unknown as AppConfig,
      ],
    ])('sends nothing when %s', async (_name, appConfig) => {
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ tenantId: 'tenant-1', runId: 'run-1', appConfig })).toEqual(
        SUPPRESSED,
      );
    });

    it('sends nothing when the tracing runtime cannot mask', async () => {
      runtime(false);
      const { buildLangfuseConfig } = await import('./config');
      const input = {
        tenantId: 'tenant-1',
        runId: 'run-1',
        appConfig: protect({ trace: { temporaryChats: true } }),
      };

      expect(buildLangfuseConfig(input)).toEqual(SUPPRESSED);
      expect(buildLangfuseConfig({ ...input, appConfig: undefined })).toMatchObject({
        baseUrl: 'http://collector-from-env:4318',
      });
    });

    it('sends nothing for a run with no trace to bind the admission to', async () => {
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ tenantId: 'tenant-1', appConfig: protect() })).toEqual(
        SUPPRESSED,
      );
    });

    it('still honors the temporary chat rule', async () => {
      const { buildLangfuseConfig } = await import('./config');

      expect(
        buildLangfuseConfig({
          tenantId: 'tenant-1',
          runId: 'run-1',
          isTemporary: true,
          appConfig: protect(),
        }),
      ).toEqual(SUPPRESSED);
    });

    it('exports nothing read from the user and keeps the request fields', async () => {
      const { buildLangfuseConfig } = await import('./config');
      const trace = {
        userIdField: 'email',
        userMetadataFields: ['email', 'role'],
        conversationMetadataFields: ['conversationId', 'model'],
      };
      const input = {
        tenantId: 'tenant-1',
        runId: 'run-1',
        user: { id: 'user-1', email: 'alice@example.com', role: 'USER' },
        traceContext: { conversationId: 'convo-1', model: 'gpt-5' },
      };

      const masked = buildLangfuseConfig({ ...input, appConfig: protect({ trace }) });
      expect(masked).not.toHaveProperty('userId');
      expect(masked.metadata).toEqual({
        'librechat.conversation.id': 'convo-1',
        'librechat.model': 'gpt-5',
        'librechat.tenant.id': 'tenant-1',
      });

      const ordinary = buildLangfuseConfig({
        ...input,
        appConfig: { langfuse: { trace } } as unknown as AppConfig,
      });
      expect(ordinary.userId).toBe('alice@example.com');
      expect(ordinary.metadata).toMatchObject({ 'librechat.user.email': 'alice@example.com' });
    });

    it('reaches the tenant project and the central one by default', async () => {
      const { encryptV3 } = await import('@librechat/data-schemas');
      const { buildLangfuseConfig } = await import('./config');

      const config = buildLangfuseConfig({
        tenantId: 'tenant-1',
        runId: 'run-1',
        appConfig: protect({
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        }),
      });

      expect(config).toMatchObject({
        ...MASKED,
        baseUrl: 'http://collector-from-env:4318/tenant/eu',
        librechatTraceAttributes: {
          ...exportTelemetry('tenant_fanout', 'configured'),
          'librechat.langfuse.tenant_export.enabled': 'true',
        },
      });
      expect(config.librechatTraceAttributes).not.toHaveProperty(CENTRAL_EXPORT_ATTRIBUTE);
    });

    it('reaches only the tenant project in tenant mode', async () => {
      const { encryptV3 } = await import('@librechat/data-schemas');
      const { buildLangfuseConfig } = await import('./config');
      const protectedTraces = { mode: 'tenant' };

      const config = buildLangfuseConfig({
        tenantId: 'tenant-1',
        runId: 'run-1',
        appConfig: protect({
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
          protectedTraces,
        }),
      });
      expect(config).toMatchObject({
        ...MASKED,
        publicKey: 'pk-tenant-1',
        librechatTraceAttributes: {
          [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
          'librechat.langfuse.tenant_export.enabled': 'true',
          'librechat.langfuse.destination': 'eu',
        },
      });
      expect(config.baseUrl).toMatch(/^http:\/\/collector-from-env:4318\/tenant\/eu\//);
      expect(config).not.toHaveProperty('enabled');

      // The same mode leaves an unprotected deployment's central export alone.
      expect(
        buildLangfuseConfig({
          tenantId: 'tenant-1',
          runId: 'run-1',
          appConfig: { langfuse: { protectedTraces } } as unknown as AppConfig,
        }).librechatTraceAttributes,
      ).not.toHaveProperty(CENTRAL_EXPORT_ATTRIBUTE);
    });

    it('sends nothing in tenant mode without a tenant project', async () => {
      const { buildLangfuseConfig } = await import('./config');
      const appConfig = protect({ protectedTraces: { mode: 'tenant' } });

      expect(
        buildLangfuseConfig({ tenantId: 'tenant-1', runId: 'run-1', appConfig }),
      ).toMatchObject({ enabled: false });

      delete process.env.LANGFUSE_FANOUT_ENABLED;
      delete process.env.TENANT_ISOLATION_STRICT;
      expect(
        buildLangfuseConfig({ tenantId: 'tenant-1', runId: 'run-1', appConfig }),
      ).toMatchObject({ enabled: false });
    });
  });

  it('does not trace a temporary chat to any destination', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        tenantId: 'tenant-1',
        isTemporary: true,
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      enabled: false,
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('does not trace a run when retention forces every chat temporary', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: { interfaceConfig: { retentionMode: 'ephemeral' } } as unknown as AppConfig,
      }),
    ).toMatchObject({ enabled: false });
  });

  it('traces a temporary chat when the deployment opts in', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://env.langfuse.example';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        isTemporary: true,
        appConfig: { langfuse: { trace: { temporaryChats: true } } } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://env.langfuse.example',
    });
  });

  it('does not trace a disabled stored connection in single-tenant mode', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: {
          langfuse: {
            enabled: false,
            publicKey: 'pk-stored',
            secretKey: encryptV3('sk-stored'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      enabled: false,
    });
  });

  it.each(['false', '0', 'no', 'off'])(
    'disables traces when LANGFUSE_TRACING_ENABLED is %s',
    async (value) => {
      process.env.LANGFUSE_TRACING_ENABLED = value;
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
      process.env.LANGFUSE_SECRET_KEY = 'sk-central';
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ runId: 'run-1' })).toEqual({
        deterministicTraceId: true,
        enabled: false,
      });
    },
  );

  it('applies fractional sampling to deterministic run trace IDs', async () => {
    process.env.LANGFUSE_SAMPLE_RATE = '0.5';
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    const { buildLangfuseConfig } = await import('./config');

    expect(buildLangfuseConfig({ runId: 'sampled-run' })).toEqual({
      deterministicTraceId: true,
      enabled: false,
    });
    expect(buildLangfuseConfig({ runId: 'unsampled-run' })).toMatchObject({
      deterministicTraceId: true,
      publicKey: 'pk-central',
      secretKey: 'sk-central',
    });
  });

  it('decrypts encrypted tenant secrets for tenant trace export', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout-collector:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    const config = buildLangfuseConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as unknown as AppConfig,
    });

    expect(config).toMatchObject({
      publicKey: 'pk-tenant-1',
      secretKey: 'sk-tenant-1',
      baseUrl: 'http://langfuse-fanout-collector:4318/tenant/eu',
      librechatTraceAttributes: {
        ...exportTelemetry('tenant_fanout', 'configured'),
        'librechat.langfuse.tenant_export.enabled': 'true',
        'librechat.langfuse.destination': 'eu',
      },
    });
    expect(config).not.toHaveProperty('mediaUploadEnabled');
  });

  it('fails closed to central-only export when tenant secret decryption fails', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout-collector:4318';
    const { buildLangfuseConfig } = await import('./config');

    const config = buildLangfuseConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: 'v3:not-valid-ciphertext',
          destination: 'eu',
        },
      } as unknown as AppConfig,
    });

    expect(config).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://langfuse-fanout-collector:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'missing_credentials'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('fails closed to central-only export when tenant secret is plaintext at runtime', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout-collector:4318';
    const { buildLangfuseConfig } = await import('./config');

    const config = buildLangfuseConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: 'sk-tenant-1',
          destination: 'eu',
        },
      } as unknown as AppConfig,
    });

    expect(config).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://langfuse-fanout-collector:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'missing_credentials'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('keeps central export enabled by default', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    const { buildLangfuseConfig } = await import('./config');

    expect(buildLangfuseConfig({ tenantId: 'tenant-1' })).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-central',
      secretKey: 'sk-central',
      baseUrl: 'https://central.langfuse.example',
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('records when fanout is enabled without a collector URL', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    const { buildLangfuseConfig } = await import('./config');

    expect(buildLangfuseConfig({ tenantId: 'tenant-1' })).toMatchObject({
      publicKey: 'pk-central',
      secretKey: 'sk-central',
      librechatTraceAttributes: exportTelemetry('central_only', 'collector_unconfigured'),
    });
  });

  it('records when an enabled tenant connection has an unknown destination', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'unknown-destination',
          },
        } as unknown as AppConfig,
      }),
    ).toMatchObject({
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'destination_unconfigured'),
    });
  });

  it('disables direct central tracing when central export is disabled', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        centralTraceExportEnabled: false,
      }),
    ).toEqual({
      deterministicTraceId: true,
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      enabled: false,
      librechatTraceAttributes: {
        [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
        ...exportTelemetry('disabled', 'fanout_disabled'),
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it('does not emit central-suppressed traces when there is no tenant fanout route', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        centralTraceExportEnabled: false,
      }),
    ).toEqual({
      deterministicTraceId: true,
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      enabled: false,
      librechatTraceAttributes: {
        [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
        ...exportTelemetry('disabled', 'tenant_disabled'),
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it('routes encrypted tenant credentials while marking central export disabled', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        centralTraceExportEnabled: false,
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toMatchObject({
      deterministicTraceId: true,
      publicKey: 'pk-tenant-1',
      secretKey: 'sk-tenant-1',
      baseUrl: 'http://collector-from-env:4318/tenant/us/central-media-disabled',
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      librechatTraceAttributes: {
        [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
        ...exportTelemetry('tenant_fanout', 'configured'),
        'librechat.langfuse.tenant_export.enabled': 'true',
        'librechat.langfuse.destination': 'us',
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it('does not emit central-suppressed traces when tenant fanout is emergency-disabled', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = 'true';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        centralTraceExportEnabled: false,
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      enabled: false,
      librechatTraceAttributes: {
        [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
        ...exportTelemetry('disabled', 'emergency_disabled'),
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it('keeps central collector export when the tenant connection is disabled', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: false,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('keeps central collector export when tenant enabled is missing', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('does not emit central-suppressed traces when the tenant connection is disabled', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        centralTraceExportEnabled: false,
        appConfig: {
          langfuse: {
            enabled: false,
          },
        } as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      enabled: false,
      librechatTraceAttributes: {
        [CENTRAL_EXPORT_ATTRIBUTE]: 'false',
        ...exportTelemetry('disabled', 'tenant_disabled'),
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it.each(['true', '1', 'yes', 'on'])(
    'disables central collector media uploads when LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED is %s',
    async (value) => {
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
      process.env.LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED = value;
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ tenantId: 'tenant-1' })).toEqual({
        deterministicTraceId: true,
        baseUrl: 'http://collector-from-env:4318',
        mediaUploadEnabled: false,
        librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled'),
        metadata: { 'librechat.tenant.id': 'tenant-1' },
        tags: ['tenant:tenant-1'],
      });
    },
  );

  it.each(['false', '0', 'no', 'off', ''])(
    'keeps central collector media uploads at the SDK default when LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED is %s',
    async (value) => {
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
      process.env.LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED = value;
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ tenantId: 'tenant-1' })).toEqual({
        deterministicTraceId: true,
        baseUrl: 'http://collector-from-env:4318',
        librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled'),
        metadata: { 'librechat.tenant.id': 'tenant-1' },
        tags: ['tenant:tenant-1'],
      });
    },
  );

  it('sends configured headers with env-credential central export', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: {
          langfuse: { headers: { 'CF-Access-Client-Id': 'proxy-client' } },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://langfuse.internal',
      additionalHeaders: { 'CF-Access-Client-Id': 'proxy-client' },
    });
  });

  it('sends configured headers with a stored tenant connection', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_FANOUT_TENANT_US_BASE_URL = 'https://us.langfuse.internal';
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-stored',
            secretKey: encryptV3('sk-stored'),
            destination: 'us',
            headers: { 'X-Proxy-Token': 'tenant-token' },
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-stored',
      secretKey: 'sk-stored',
      baseUrl: 'https://us.langfuse.internal',
      additionalHeaders: { 'X-Proxy-Token': 'tenant-token' },
    });
    delete process.env.LANGFUSE_FANOUT_TENANT_US_BASE_URL;
  });

  it('withholds headers from an origin the deployment never configured', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    const { encryptV3 } = await import('@librechat/data-schemas');
    const { buildLangfuseConfig } = await import('./config');

    /** The destination here is the built-in Langfuse Cloud default. A proxy
     *  credential meant for an internal gateway must not be disclosed to a
     *  third-party origin the operator never pointed at. */
    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-stored',
          secretKey: encryptV3('sk-stored'),
          destination: 'us',
          headers: { 'X-Proxy-Token': 'internal-gateway-token' },
        },
      } as unknown as AppConfig,
    });

    expect(built).not.toHaveProperty('additionalHeaders');
    expect(JSON.stringify(built)).not.toContain('internal-gateway-token');
  });

  it('withholds headers from central cloud export while the collector still receives them', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector:4318';
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    const appConfig = {
      langfuse: { headers: { 'X-Gateway-Key': 'gateway' } },
    } as unknown as AppConfig;

    expect(buildLangfuseConfig({ tenantId: 'tenant-1', appConfig })).toMatchObject({
      baseUrl: 'http://collector:4318',
      additionalHeaders: { 'X-Gateway-Key': 'gateway' },
    });

    /** Without fanout the same config exports straight to Langfuse Cloud, which
     *  must not receive the collector's credential. */
    delete process.env.LANGFUSE_FANOUT_ENABLED;
    delete process.env.LANGFUSE_FANOUT_COLLECTOR_URL;
    delete process.env.TENANT_ISOLATION_STRICT;
    const direct = buildLangfuseConfig({ runId: 'run-1', appConfig });
    expect(direct).toMatchObject({ baseUrl: 'https://cloud.langfuse.com' });
    expect(direct).not.toHaveProperty('additionalHeaders');
  });

  it('sends configured headers to the fanout collector', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector:4318';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: { headers: { 'X-Gateway-Key': 'gateway' } },
        } as unknown as AppConfig,
      }),
    ).toMatchObject({
      baseUrl: 'http://collector:4318',
      additionalHeaders: { 'X-Gateway-Key': 'gateway' },
    });
  });

  it('interpolates env vars in headers and drops the unresolved', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_PROXY_TOKEN = 'resolved-token';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Proxy-Token': '${LANGFUSE_PROXY_TOKEN}',
            'X-Missing': '${LANGFUSE_HEADER_NOT_SET}',
            'X-Blank': '   ',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    expect(built.additionalHeaders).toEqual({ 'X-Proxy-Token': 'resolved-token' });
    delete process.env.LANGFUSE_PROXY_TOKEN;
  });

  it('collapses case-variant header names to a single spelling', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            authorization: 'Bearer first',
            AUTHORIZATION: 'Bearer second',
            'X-Other': 'kept',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** Two spellings surviving would let one slip past the single-key
     *  displacement in `mergeHeaders` and be appended by fetch. */
    expect(
      Object.keys(built.additionalHeaders ?? {}).filter(
        (key) => key.toLowerCase() === 'authorization',
      ),
    ).toHaveLength(1);
    expect(built.additionalHeaders?.['X-Other']).toBe('kept');
  });

  it('encodes header values that fetch cannot transmit verbatim', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_TEAM_HEADER = 'Marić';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Latin1': 'José',
            'X-Extended': 'Marić',
            'X-FromEnv': '${LANGFUSE_TEAM_HEADER}',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** Characters above U+00FF throw in the `Headers` constructor, so they must
     *  be encoded before they reach any request. Latin-1 passes through. */
    expect(built.additionalHeaders?.['X-Latin1']).toBe('José');
    expect(built.additionalHeaders?.['X-Extended']).toBe('b64:TWFyacSH');
    expect(built.additionalHeaders?.['X-FromEnv']).toBe('b64:TWFyacSH');
    expect(() => new Headers(built.additionalHeaders)).not.toThrow();
    delete process.env.LANGFUSE_TEAM_HEADER;
  });

  it('drops header names that are not valid HTTP tokens', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X Proxy Token': 'spaces',
            'X-Proxy-Token:': 'colon',
            '  X-Padded  ': 'trimmed-to-valid',
            'X-Valid': 'kept',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** An invalid name throws in the `Headers` constructor, which would take
     *  down every request rather than just this header. */
    expect(built.additionalHeaders).toEqual({
      'X-Padded': 'trimmed-to-valid',
      'X-Valid': 'kept',
    });
    expect(() => new Headers(built.additionalHeaders)).not.toThrow();
  });

  it('keeps a resolved credential that itself contains ${...}', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_PROXY_TOKEN = 'abc${def}ghi';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Proxy-Token': '${LANGFUSE_PROXY_TOKEN}',
            'X-Missing': '${LANGFUSE_HEADER_NOT_SET}',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** Gateway tokens are arbitrary strings; testing the *resolved* text for
     *  `${...}` cannot distinguish a failed substitution from a credential
     *  that merely contains those characters. */
    expect(built.additionalHeaders).toEqual({ 'X-Proxy-Token': 'abc${def}ghi' });
    delete process.env.LANGFUSE_PROXY_TOKEN;
  });

  it('does not strip a user placeholder that a resolved credential contains', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_PROXY_TOKEN = 'abc{{LIBRECHAT_USER_ID}}ghi';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Proxy-Token': '${LANGFUSE_PROXY_TOKEN}',
            'X-Templated': 'keep{{LIBRECHAT_USER_ID}}me',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** The placeholder in the *configured* value is stripped; an identical span
     *  that arrives inside the resolved credential is data, not syntax. */
    expect(built.additionalHeaders).toEqual({
      'X-Proxy-Token': 'abc{{LIBRECHAT_USER_ID}}ghi',
      'X-Templated': 'keepme',
    });
    delete process.env.LANGFUSE_PROXY_TOKEN;
  });

  it('does not re-expand a placeholder that a resolved credential contains', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_EMBEDDED_NAME = 'SHOULD-NOT-APPEAR';
    process.env.LANGFUSE_PROXY_TOKEN = 'abc${LANGFUSE_EMBEDDED_NAME}ghi';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: { headers: { 'X-Proxy-Token': '${LANGFUSE_PROXY_TOKEN}' } },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** The embedded name is *set* here, so a second expansion pass would
     *  rewrite the credential rather than leave it — the earlier test only
     *  covered an unset name and could not catch that. */
    expect(built.additionalHeaders).toEqual({
      'X-Proxy-Token': 'abc${LANGFUSE_EMBEDDED_NAME}ghi',
    });
    delete process.env.LANGFUSE_EMBEDDED_NAME;
    delete process.env.LANGFUSE_PROXY_TOKEN;
  });

  it('drops headers referencing infrastructure secrets', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.JWT_SECRET = 'super-secret-jwt';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: { headers: { 'X-Leak': '${JWT_SECRET}' } },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    expect(built).not.toHaveProperty('additionalHeaders');
    expect(JSON.stringify(built)).not.toContain('super-secret-jwt');
  });

  it('drops header values carrying bytes illegal in an HTTP header', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Injected': 'token\r\nX-Evil: injected',
            'X-Nul': 'tok en',
            'X-Trailing-Newline': 'token\n',
            'X-Clean': 'token',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** A trailing newline is the common `$(cat secret)` case and is trimmed;
     *  an embedded CRLF is a request-splitting attempt and is dropped. */
    expect(built.additionalHeaders).toEqual({
      'X-Trailing-Newline': 'token',
      'X-Clean': 'token',
    });
    expect(() => new Headers(built.additionalHeaders)).not.toThrow();
  });

  it('expands a value built from several env references', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    process.env.LANGFUSE_CLIENT_ID = 'client-id';
    process.env.LANGFUSE_CLIENT_SECRET = 'client-secret';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'X-Pair': '${LANGFUSE_CLIENT_ID}:${LANGFUSE_CLIENT_SECRET}',
            'X-Suffixed': 'Bearer ${LANGFUSE_CLIENT_SECRET}',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** `extractEnvVariable`'s anchored branch is greedy, so a value that both
     *  starts and ends with a reference parses as one variable named
     *  `LANGFUSE_CLIENT_ID}:${LANGFUSE_CLIENT_SECRET` and is sent raw. */
    expect(built.additionalHeaders).toEqual({
      'X-Pair': 'client-id:client-secret',
      'X-Suffixed': 'Bearer client-secret',
    });
    delete process.env.LANGFUSE_CLIENT_ID;
    delete process.env.LANGFUSE_CLIENT_SECRET;
  });

  it('drops headers that control request framing', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.internal';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      appConfig: {
        langfuse: {
          headers: {
            'Transfer-Encoding': 'chunked',
            'content-length': '42',
            Host: 'elsewhere.example',
            'X-Valid': 'kept',
          },
        },
      } as unknown as AppConfig,
    }) as { additionalHeaders?: Record<string, string> };

    /** One of these on the shared map breaks every request the map is attached
     *  to, rather than being ignored for that header. */
    expect(built.additionalHeaders).toEqual({ 'X-Valid': 'kept' });
  });

  it('omits headers entirely when none are configured', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        appConfig: { langfuse: { headers: {} } } as unknown as AppConfig,
      }),
    ).not.toHaveProperty('additionalHeaders');
  });

  it('attaches metricsOnly privacy to an otherwise unchanged export', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    process.env.LANGFUSE_BASE_URL = 'https://env.langfuse.example';
    const { buildLangfuseConfig } = await import('./config');

    expect(
      buildLangfuseConfig({
        runId: 'run-1',
        tenantId: 'tenant-7',
        appConfig: {
          langfuse: {
            privacy: { mode: 'metricsOnly', redactionText: ' [private] ' },
          },
        } as unknown as AppConfig,
      }),
    ).toEqual({
      deterministicTraceId: true,
      privacy: { mode: 'metricsOnly', redactionText: '[private]' },
      publicKey: 'pk-env',
      secretKey: 'sk-env',
      baseUrl: 'https://env.langfuse.example',
    });
  });

  it('fails closed when the runtime cannot enforce privacy masking', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const policyModule = await import('./policy');
    const supportSpy = jest
      .spyOn(policyModule, 'isLangfusePrivacyMaskingSupported')
      .mockReturnValue(false);
    const { buildLangfuseConfig } = await import('./config');

    try {
      expect(
        buildLangfuseConfig({
          runId: 'run-1',
          appConfig: {
            langfuse: { privacy: { mode: 'metricsOnly' } },
          } as unknown as AppConfig,
        }),
      ).toEqual({
        deterministicTraceId: true,
        privacy: { mode: 'metricsOnly' },
        enabled: false,
      });
    } finally {
      supportSpy.mockRestore();
    }
  });

  it('drops allowlisted user and request trace fields under metricsOnly', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');
    const trace = {
      userIdField: 'email',
      userMetadataFields: ['email', 'username'],
      conversationMetadataFields: ['conversationId', 'model'],
    };
    const input = {
      runId: 'run-1',
      user: { id: 'user-1', email: 'alice@example.com', username: 'alice' },
      traceContext: { conversationId: 'convo-1', model: 'gpt-5' },
    };

    const full = buildLangfuseConfig({
      ...input,
      appConfig: { langfuse: { trace } } as unknown as AppConfig,
    });
    expect(full).toEqual(
      expect.objectContaining({
        userId: 'alice@example.com',
        metadata: expect.objectContaining({ 'librechat.user.email': 'alice@example.com' }),
      }),
    );

    const masked = buildLangfuseConfig({
      ...input,
      appConfig: {
        langfuse: { trace, privacy: { mode: 'metricsOnly' } },
      } as unknown as AppConfig,
    });
    expect(masked).not.toHaveProperty('userId');
    expect(masked).not.toHaveProperty('metadata');
    expect(masked).toEqual(expect.objectContaining({ privacy: { mode: 'metricsOnly' } }));
  });

  it('keeps full privacy mode exporting tenant trace data untouched', async () => {
    delete process.env.TENANT_ISOLATION_STRICT;
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
    process.env.LANGFUSE_SECRET_KEY = 'sk-env';
    const { buildLangfuseConfig } = await import('./config');

    const built = buildLangfuseConfig({
      runId: 'run-1',
      tenantId: 'tenant-7',
      appConfig: {
        langfuse: { privacy: { mode: 'full' } },
      } as unknown as AppConfig,
    });

    expect(built).not.toHaveProperty('privacy');
    expect(built).toEqual(
      expect.objectContaining({
        metadata: { 'librechat.tenant.id': 'tenant-7' },
        tags: ['tenant:tenant-7'],
      }),
    );
  });

  describe('langfuse.trace.scope', () => {
    const scoped = (scope?: 'all' | 'agents') =>
      ({ langfuse: { trace: scope ? { scope } : {} } }) as unknown as AppConfig;

    beforeEach(() => {
      delete process.env.TENANT_ISOLATION_STRICT;
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-env';
      process.env.LANGFUSE_SECRET_KEY = 'sk-env';
      process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    });

    it('traces a plain model chat when scope is unset or "all"', async () => {
      const { buildLangfuseConfig } = await import('./config');

      for (const scope of [undefined, 'all' as const]) {
        const built = buildLangfuseConfig({
          runId: 'run-1',
          agentId: 'ephemeral_abc',
          appConfig: scoped(scope),
        });
        expect(built.enabled).not.toBe(false);
        expect(built.publicKey).toBe('pk-env');
      }
    });

    it('does not trace an ephemeral agent when scope is "agents"', async () => {
      const { buildLangfuseConfig } = await import('./config');

      const built = buildLangfuseConfig({
        runId: 'run-1',
        agentId: 'ephemeral_abc',
        appConfig: scoped('agents'),
      });

      expect(built.enabled).toBe(false);
      expect(built).not.toHaveProperty('publicKey');
    });

    it('fails closed when scope is "agents" and the agent id is unknown', async () => {
      const { buildLangfuseConfig } = await import('./config');

      expect(buildLangfuseConfig({ runId: 'run-1', appConfig: scoped('agents') }).enabled).toBe(
        false,
      );
    });

    it('still traces a saved agent when scope is "agents"', async () => {
      const { buildLangfuseConfig } = await import('./config');

      const built = buildLangfuseConfig({
        runId: 'run-1',
        agentId: 'agent_abc123',
        appConfig: scoped('agents'),
      });

      expect(built.enabled).not.toBe(false);
      expect(built.publicKey).toBe('pk-env');
      expect(built.baseUrl).toBe('https://central.langfuse.example');
    });
  });
});
