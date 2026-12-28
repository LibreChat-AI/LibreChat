import { getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import { FileSources, resolvePublicImageWatermarkConfig } from 'librechat-data-provider';
import type { TThemeDefinitionConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import {
  isSharedLinksEnabled,
  resolveSharedLinkConfig,
  isFileSnapshotEnabled,
  buildSharedLinkStartupPayload,
  createSharedLinkConfigMiddleware,
} from './config';

const defaultWatermark = resolvePublicImageWatermarkConfig(undefined);

const appConfig = (overrides: Partial<AppConfig> = {}): AppConfig => ({
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  ...overrides,
});

const withSharedLinks = (
  sharedLinks: NonNullable<AppConfig['interfaceConfig']>['sharedLinks'],
): AppConfig => appConfig({ interfaceConfig: { sharedLinks } });

describe('shared-link config resolution', () => {
  const ownerConfig = appConfig({
    filters: { messages: { pii: { starterPatterns: ['sk_prefix'] } } },
  });
  const viewerConfig = appConfig();

  it('uses the share tenant policy instead of an authenticated viewer tenant policy', async () => {
    let resolvedTenantId: string | undefined;
    const getAppConfig = jest.fn(async () => {
      resolvedTenantId = getTenantId();
      return ownerConfig;
    });
    const middleware = createSharedLinkConfigMiddleware({ getAppConfig });
    const req = Object.assign({} as Parameters<typeof middleware>[0], {
      user: { id: 'viewer', tenantId: 'tenant-viewer' },
      shareTenantId: 'tenant-owner',
      config: viewerConfig,
    });
    const next = jest.fn();

    await middleware(req, {} as Parameters<typeof middleware>[1], next);

    expect(getAppConfig).toHaveBeenCalledWith({ tenantId: 'tenant-owner' });
    expect(resolvedTenantId).toBe('tenant-owner');
    expect(req.config).toBe(ownerConfig);
    expect(next).toHaveBeenCalledWith();
  });

  it.each([undefined, SYSTEM_TENANT_ID])(
    'uses base config when the share has no tenant scope (%s)',
    async (shareTenantId) => {
      const baseConfig = appConfig({
        filters: { messages: { pii: { starterPatterns: ['bearer_header'] } } },
      });
      const getAppConfig = jest.fn().mockResolvedValue(baseConfig);

      const result = await resolveSharedLinkConfig(getAppConfig, shareTenantId);

      expect(result).toBe(baseConfig);
      expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    },
  );
});

describe('fail-closed shared-link config', () => {
  const overridesUnavailable = new Error('overrides unavailable');
  /** Mirrors getAppConfig: a failed override lookup substitutes the base config unless failClosed. */
  const getAppConfig = jest.fn(async (options?: { failClosed?: boolean }) => {
    if (options?.failClosed) {
      throw overridesUnavailable;
    }
    return appConfig({ interfaceConfig: { theme: 'librechat' } });
  });

  it('rejects instead of serving the base config for a tenant link when failClosed', async () => {
    const middleware = createSharedLinkConfigMiddleware({ getAppConfig, failClosed: true });
    const req = Object.assign({} as Parameters<typeof middleware>[0], {
      shareTenantId: 'tenant-owner',
    });
    const next = jest.fn();

    await middleware(req, {} as Parameters<typeof middleware>[1], next);

    expect(next).toHaveBeenCalledWith(overridesUnavailable);
    expect(req.config).toBeUndefined();
  });

  it('keeps the base-config fallback for the default middleware', async () => {
    const config = await resolveSharedLinkConfig(getAppConfig, 'tenant-owner');

    expect(getAppConfig).toHaveBeenLastCalledWith({ tenantId: 'tenant-owner' });
    expect(config.interfaceConfig?.theme).toBe('librechat');
  });
});

describe('isFileSnapshotEnabled', () => {
  const original = process.env.SHARED_LINKS_SNAPSHOT_FILES;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.SHARED_LINKS_SNAPSHOT_FILES;
    } else {
      process.env.SHARED_LINKS_SNAPSHOT_FILES = original;
    }
  });

  it('defaults to enabled with no config or env', () => {
    delete process.env.SHARED_LINKS_SNAPSHOT_FILES;
    expect(isFileSnapshotEnabled()).toBe(true);
    expect(isFileSnapshotEnabled(appConfig())).toBe(true);
  });

  it('honors yaml snapshotFiles: false', () => {
    delete process.env.SHARED_LINKS_SNAPSHOT_FILES;
    expect(isFileSnapshotEnabled(withSharedLinks({ snapshotFiles: false }))).toBe(false);
  });

  it('defaults enabled when sharedLinks is a boolean', () => {
    delete process.env.SHARED_LINKS_SNAPSHOT_FILES;
    expect(isFileSnapshotEnabled(withSharedLinks(true))).toBe(true);
  });

  it('env override wins over yaml (env false beats yaml true)', () => {
    process.env.SHARED_LINKS_SNAPSHOT_FILES = 'false';
    expect(isFileSnapshotEnabled(withSharedLinks({ snapshotFiles: true }))).toBe(false);
  });

  it('env override wins over yaml (env true beats yaml false)', () => {
    process.env.SHARED_LINKS_SNAPSHOT_FILES = 'true';
    expect(isFileSnapshotEnabled(withSharedLinks({ snapshotFiles: false }))).toBe(true);
  });
});

describe('isSharedLinksEnabled', () => {
  it('enables shared links when ALLOW_SHARED_LINKS is unset', () => {
    expect(isSharedLinksEnabled({})).toBe(true);
  });

  it('follows an explicit ALLOW_SHARED_LINKS value', () => {
    expect(isSharedLinksEnabled({ ALLOW_SHARED_LINKS: 'true' })).toBe(true);
    expect(isSharedLinksEnabled({ ALLOW_SHARED_LINKS: ' TRUE ' })).toBe(true);
    expect(isSharedLinksEnabled({ ALLOW_SHARED_LINKS: 'false' })).toBe(false);
    expect(isSharedLinksEnabled({ ALLOW_SHARED_LINKS: '' })).toBe(false);
  });
});

describe('buildSharedLinkStartupPayload', () => {
  it.each([0, 100, 60000])(
    'includes the configured highlight cadence %i without other settings',
    (codeHighlightThrottleMs) => {
      expect(
        buildSharedLinkStartupPayload(
          appConfig({
            interfaceConfig: {
              codeHighlightThrottleMs,
              modelSelect: true,
            },
          }),
          {},
        ),
      ).toEqual({
        appTitle: 'LibreChat',
        interface: { codeHighlightThrottleMs },
        watermark: defaultWatermark,
      });
    },
  );

  it('builds the share-view startup allowlist', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'https://example.com/privacy' },
          termsOfService: { externalUrl: 'https://example.com/tos' },
          modelSelect: true,
        },
      }),
      {
        ANALYTICS_GTM_ID: 'GTM-XYZ',
        APP_TITLE: 'Test Chat',
        CUSTOM_FOOTER: 'Shared footer',
        SANDPACK_BUNDLER_URL: 'https://bundler.example.com',
        SANDPACK_STATIC_BUNDLER_URL: 'https://static-bundler.example.com',
      },
    );

    expect(payload).toEqual({
      appTitle: 'Test Chat',
      analyticsGtmId: 'GTM-XYZ',
      bundlerURL: 'https://bundler.example.com',
      staticBundlerURL: 'https://static-bundler.example.com',
      customFooter: 'Shared footer',
      interface: {
        privacyPolicy: { externalUrl: 'https://example.com/privacy' },
        termsOfService: { externalUrl: 'https://example.com/tos' },
      },
      watermark: defaultWatermark,
    });
  });

  it('omits bundler URLs that are set to an empty string', () => {
    const payload = buildSharedLinkStartupPayload(appConfig({}), {
      SANDPACK_BUNDLER_URL: '',
      SANDPACK_STATIC_BUNDLER_URL: '',
    });

    expect(payload).not.toHaveProperty('bundlerURL');
    expect(payload).not.toHaveProperty('staticBundlerURL');
  });

  it('never hands an anonymous share viewer a policy link that would run script', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({
        interfaceConfig: {
          privacyPolicy: { externalUrl: 'javascript:alert(document.domain)' },
          termsOfService: { externalUrl: 'https://example.com/tos', openNewTab: true },
        },
      }),
      {},
    );

    expect(JSON.parse(JSON.stringify(payload))).toEqual({
      appTitle: 'LibreChat',
      interface: {
        privacyPolicy: {},
        termsOfService: { externalUrl: 'https://example.com/tos', openNewTab: true },
      },
      watermark: defaultWatermark,
    });
  });

  it.each<[string, TThemeDefinitionConfig | string]>([
    ['a bundled name', 'clickhouse'],
    [
      'an inline definition',
      {
        version: 1,
        name: 'acme',
        modes: { light: { colors: { 'rgb-surface-primary': '1 2 3' } } },
      },
    ],
  ])('carries the link tenant deployment theme as %s', (_label, theme) => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({ interfaceConfig: { theme, modelSelect: true } }),
      {},
    );

    expect(payload).toEqual({
      appTitle: 'LibreChat',
      interface: { theme },
      watermark: defaultWatermark,
    });
  });

  it('omits a theme that does not match the deployment theme schema', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({ interfaceConfig: { theme: { name: 'broken', modes: {} } } }),
      {},
    );

    expect(payload).toEqual({ appTitle: 'LibreChat', watermark: defaultWatermark });
  });

  it('serves the share tenant theme rather than the viewer tenant theme', async () => {
    const configs: Record<string, AppConfig> = {
      'tenant-owner': appConfig({ interfaceConfig: { theme: 'clickhouse' } }),
      'tenant-viewer': appConfig({ interfaceConfig: { theme: 'librechat' } }),
    };
    const getAppConfig = jest.fn(async () => configs[getTenantId() ?? ''] ?? appConfig());

    const config = await resolveSharedLinkConfig(getAppConfig, 'tenant-owner');

    expect(buildSharedLinkStartupPayload(config, {}).interface).toEqual({ theme: 'clickhouse' });
  });

  it('passes a consent-free analytics setting to the share view', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({ interfaceConfig: { analyticsConsent: false } }),
      { ANALYTICS_GTM_ID: 'GTM-XYZ' },
    );

    expect(payload).toEqual({
      appTitle: 'LibreChat',
      analyticsGtmId: 'GTM-XYZ',
      interface: { analyticsConsent: false },
      watermark: defaultWatermark,
    });
  });

  it('defaults the app title and omits unrelated interface config', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({ interfaceConfig: { modelSelect: true } }),
      {},
    );

    expect(payload).toEqual({ appTitle: 'LibreChat', watermark: defaultWatermark });
  });

  it('includes the public watermark slice for shared-chat image labels', () => {
    const payload = buildSharedLinkStartupPayload(
      appConfig({
        fileConfig: {
          imageGeneration: {
            watermark: {
              enabled: true,
              userConfigurable: true,
              text: { en: '{{0}} Generated', nl: 'Gemaakt met {{0}}' },
            },
          },
        },
      }),
      {},
    );

    expect(payload.watermark).toEqual(
      expect.objectContaining({
        enabled: true,
        userConfigurable: true,
        languages: ['en', 'nl'],
      }),
    );
  });
});
