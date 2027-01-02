import yaml from 'js-yaml';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  paramDefinitionSchema,
  agentsEndpointSchema,
  azureEndpointSchema,
  baseEndpointSchema,
  endpointSchema,
  RetentionMode,
  isAllDataRetention,
  isForcedTemporaryRetention,
  configSchema,
  BASE_ONLY_CONFIG_SECTIONS,
  balanceSchema,
  interfaceSchema,
  fileStorageSchema,
  fileStrategiesSchema,
  normalizeAgentSelectorLimit,
  getConfigDefaults,
  MAX_CODE_HIGHLIGHT_THROTTLE_MS,
  normalizeCodeHighlightThrottleMs,
  DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS,
  DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS,
  DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT,
  DEFAULT_AVATAR_REFRESH_BATCH_SIZE,
  DEFAULT_AVATAR_REFRESH_MAX_AGENTS,
  SKILL_SYNC_MAX_INTERVAL_MINUTES,
  summarizationTriggerSchema,
  summarizationConfigSchema,
  retainRecentConfigSchema,
  MAX_SUBAGENTS,
  MAX_SUBAGENTS_CEILING,
  setMaxSubagents,
  traceViewerDefaults,
  resolveTraceViewerConfig,
  outboundTimeoutsSchema,
} from '../src/config';
import {
  tModelSpecPresetSchema,
  EModelEndpoint,
  ReasoningParameterFormat,
  ReasoningResponseKey,
  resolveLocalizedString,
} from '../src/schemas';
import { specsConfigSchema, tModelSpecSchema, materializeModelSpecEndpoints } from '../src/models';
import { FileSources } from '../src/types/files';

it('lets operators tune the marketplace recount budgets independently', () => {
  const { marketplace } = configSchema.parse({
    version: '1.3.1',
    marketplace: {
      moderation: { reportRecountAttempts: 2 },
      installRepair: { recountAttempts: 7 },
    },
  });
  expect(marketplace?.moderation.reportRecountAttempts).toBe(2);
  expect(marketplace?.installRepair.recountAttempts).toBe(7);
});

describe('paramDefinitionSchema', () => {
  it('accepts a minimal definition with only key', () => {
    const result = paramDefinitionSchema.safeParse({ key: 'temperature' });
    expect(result.success).toBe(true);
  });

  it('accepts a full definition with all fields', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'temperature',
      type: 'number',
      component: 'slider',
      default: 0.7,
      label: 'Temperature',
      range: { min: 0, max: 2, step: 0.01 },
      columns: 2,
      columnSpan: 1,
      includeInput: true,
      descriptionSide: 'right',
    });
    expect(result.success).toBe(true);
  });

  /**
   * The shared `SettingRange` exposes it, so a configured sentinel range would
   * otherwise reach the UI with its positive floor silently dropped.
   */
  it('preserves a configured positiveMin on the range', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'thinkingBudget',
      type: 'number',
      component: 'slider',
      range: { min: -1, max: 32768, step: 1, positiveMin: 128 },
    });

    expect(result.success).toBe(true);
    expect(result.success && result.data.range).toEqual({
      min: -1,
      max: 32768,
      step: 1,
      positiveMin: 128,
    });
  });

  /** The floor would admit nothing but the sentinel while the clamp maps every
   *  non-negative input onto a maximum the generated schema then rejects. */
  it('rejects a positiveMin above the range maximum', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'thinkingBudget',
      type: 'number',
      component: 'slider',
      range: { min: -1, max: 100, positiveMin: 200 },
    });

    expect(result.success).toBe(false);
  });

  it('rejects columns > 4', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      columns: 5,
    });
    expect(result.success).toBe(false);
  });

  it('rejects columns < 1', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      columns: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-integer columns', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      columns: 2.5,
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-integer columnSpan', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      columnSpan: 1.5,
    });
    expect(result.success).toBe(false);
  });

  it('rejects negative minTags', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      minTags: -1,
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid descriptionSide', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      descriptionSide: 'diagonal',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid type enum value', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      type: 'invalid',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid component enum value', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'test',
      component: 'wheel',
    });
    expect(result.success).toBe(false);
  });

  it('allows type and component to be omitted (merged from defaults at runtime)', () => {
    const result = paramDefinitionSchema.safeParse({
      key: 'temperature',
      range: { min: 0, max: 2, step: 0.01 },
    });
    expect(result.success).toBe(true);
    expect(result.data).not.toHaveProperty('type');
    expect(result.data).not.toHaveProperty('component');
  });
});

describe('tModelSpecPresetSchema', () => {
  it('strips system/DB fields from preset', () => {
    const result = tModelSpecPresetSchema.safeParse({
      conversationId: 'conv-123',
      presetId: 'preset-456',
      title: 'My Preset',
      defaultPreset: true,
      order: 3,
      isArchived: true,
      user: 'user123',
      messages: ['msg1'],
      tags: ['tag1'],
      file_ids: ['file1'],
      expiredAt: '2026-12-31',
      parentMessageId: 'parent1',
      model: 'gpt-4o',
      endpoint: EModelEndpoint.openAI,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('conversationId');
      expect(result.data).not.toHaveProperty('presetId');
      expect(result.data).not.toHaveProperty('title');
      expect(result.data).not.toHaveProperty('defaultPreset');
      expect(result.data).not.toHaveProperty('order');
      expect(result.data).not.toHaveProperty('isArchived');
      expect(result.data).not.toHaveProperty('user');
      expect(result.data).not.toHaveProperty('messages');
      expect(result.data).not.toHaveProperty('tags');
      expect(result.data).not.toHaveProperty('file_ids');
      expect(result.data).not.toHaveProperty('expiredAt');
      expect(result.data).not.toHaveProperty('parentMessageId');
      expect(result.data).toHaveProperty('model', 'gpt-4o');
    }
  });

  it('strips deprecated fields', () => {
    const result = tModelSpecPresetSchema.safeParse({
      resendImages: true,
      chatGptLabel: 'old-label',
      model: 'gpt-4o',
      endpoint: EModelEndpoint.openAI,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('resendImages');
      expect(result.data).not.toHaveProperty('chatGptLabel');
    }
  });

  it('strips client-managed and preset-override fields', () => {
    const result = tModelSpecPresetSchema.safeParse({
      spec: 'some-spec',
      presetOverride: { model: 'other' },
      model: 'gpt-4o',
      endpoint: EModelEndpoint.openAI,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('spec');
      expect(result.data).not.toHaveProperty('presetOverride');
    }
  });

  it('preserves admin-configurable display fields (greeting, iconURL)', () => {
    const result = tModelSpecPresetSchema.safeParse({
      greeting: 'Hello!',
      iconURL: 'https://example.com/icon.png',
      model: 'gpt-4o',
      endpoint: EModelEndpoint.openAI,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveProperty('greeting', 'Hello!');
      expect(result.data).toHaveProperty('iconURL', 'https://example.com/icon.png');
    }
  });

  it('preserves valid preset fields', () => {
    const result = tModelSpecPresetSchema.safeParse({
      model: 'gpt-4o',
      endpoint: EModelEndpoint.openAI,
      temperature: 0.7,
      topP: 0.9,
      maxOutputTokens: 4096,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.model).toBe('gpt-4o');
      expect(result.data.temperature).toBe(0.7);
      expect(result.data.topP).toBe(0.9);
      expect(result.data.maxOutputTokens).toBe(4096);
    }
  });
});

describe('endpointSchema deprecated fields', () => {
  const validEndpoint = {
    name: 'CustomEndpoint',
    apiKey: 'test-key',
    baseURL: 'https://api.example.com',
    models: { default: ['model-1'] },
  };

  it('silently strips deprecated summarize field', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      summarize: true,
      summaryModel: 'gpt-4o',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('summarize');
      expect(result.data).not.toHaveProperty('summaryModel');
    }
  });

  it('silently strips deprecated customOrder field', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customOrder: 5,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('customOrder');
    }
  });
});

describe('endpointSchema modelLabels', () => {
  const validEndpoint = {
    name: 'CustomEndpoint',
    apiKey: 'test-key',
    baseURL: 'https://api.example.com',
    models: { default: ['claude-opus-4-8'] },
  };

  it('keeps a declared label map, which is otherwise stripped as an unknown key', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      modelLabels: { 'claude-opus-4-8': 'Opus 4.8' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.modelLabels).toEqual({ 'claude-opus-4-8': 'Opus 4.8' });
    }
  });

  it('rejects a non-string label', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      modelLabels: { 'claude-opus-4-8': 4.8 },
    });
    expect(result.success).toBe(false);
  });

  it('trims declared labels', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      modelLabels: { 'claude-opus-4-8': ' Opus 4.8 ' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.modelLabels).toEqual({ 'claude-opus-4-8': 'Opus 4.8' });
    }
  });

  it('stays optional and accepts labels for undeclared models', () => {
    const omitted = endpointSchema.safeParse(validEndpoint);
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.modelLabels).toBeUndefined();
    }

    const extra = endpointSchema.safeParse({
      ...validEndpoint,
      modelLabels: { 'undeclared-model': 'Undeclared Model' },
    });
    expect(extra.success).toBe(true);
    if (extra.success) {
      expect(extra.data.modelLabels).toEqual({ 'undeclared-model': 'Undeclared Model' });
    }
  });
});

describe('endpointSchema addParams validation', () => {
  const validEndpoint = {
    name: 'CustomEndpoint',
    apiKey: 'test-key',
    baseURL: 'https://api.example.com',
    models: { default: ['model-1'] },
  };
  const nestedAddParams = {
    provider: {
      only: ['z-ai'],
      quantizations: ['int4'],
    },
  };

  it('accepts nested addParams objects and arrays', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      addParams: nestedAddParams,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.addParams).toEqual(nestedAddParams);
    }
  });

  it('keeps configSchema validation intact with nested custom addParams', () => {
    const result = configSchema.safeParse({
      version: '1.0.0',
      endpoints: {
        custom: [
          {
            ...validEndpoint,
            addParams: nestedAddParams,
          },
        ],
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts boolean web_search in addParams', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      addParams: {
        provider: {
          only: ['z-ai'],
        },
        web_search: true,
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts scalar addParams values', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      addParams: {
        model: 'custom-model',
        retries: 2,
        metadata: null,
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts custom reasoning format config', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: {
        reasoningFormat: ReasoningParameterFormat.reasoningObject,
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customParams?.reasoningFormat).toBe(
        ReasoningParameterFormat.reasoningObject,
      );
    }
  });

  it('rejects invalid custom reasoning format config', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: {
        reasoningFormat: 'provider_magic',
      },
    });

    expect(result.success).toBe(false);
  });

  it('accepts a reasoning catalog timeout within bounds', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogTimeoutMs: 8000 },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customParams?.reasoningCatalogTimeoutMs).toBe(8000);
    }
  });

  it.each([0, 100, 60000, 1.5])('rejects reasoning catalog timeout %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogTimeoutMs: value },
    });

    expect(result.success).toBe(false);
  });

  it('accepts a reasoning catalog page limit within bounds', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogMaxPages: 50 },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customParams?.reasoningCatalogMaxPages).toBe(50);
    }
  });

  it.each([0, 201, 1.5])('rejects reasoning catalog page limit %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogMaxPages: value },
    });

    expect(result.success).toBe(false);
  });

  it.each([0, 30000, 600000])('accepts a reasoning catalog failure window of %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogFailureTtlMs: value },
    });

    expect(result.success).toBe(true);
  });

  it.each([-1, 600001, 1.5])('rejects reasoning catalog failure window %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogFailureTtlMs: value },
    });

    expect(result.success).toBe(false);
  });

  it.each([60000, 3600000, 86400000])('accepts a reasoning catalog lifetime of %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogTtlMs: value },
    });

    expect(result.success).toBe(true);
  });

  it.each([0, 59999, 86400001, 1.5])('rejects reasoning catalog lifetime %s', (value) => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: { reasoningCatalogTtlMs: value },
    });

    expect(result.success).toBe(false);
  });

  it('accepts custom reasoning response key config', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: {
        reasoningKey: ReasoningResponseKey.reasoning,
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customParams?.reasoningKey).toBe(ReasoningResponseKey.reasoning);
    }
  });

  it('rejects invalid custom reasoning response key config', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      customParams: {
        reasoningKey: 'reasoning_text',
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects non-boolean web_search objects in addParams', () => {
    const result = endpointSchema.safeParse({
      ...validEndpoint,
      addParams: {
        provider: {
          only: ['z-ai'],
        },
        web_search: {
          enabled: true,
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects configSchema entries with non-boolean web_search objects in custom addParams', () => {
    const result = configSchema.safeParse({
      version: '1.0.0',
      endpoints: {
        custom: [
          {
            ...validEndpoint,
            addParams: {
              provider: {
                only: ['z-ai'],
              },
              web_search: {
                enabled: true,
              },
            },
          },
        ],
      },
    });
    expect(result.success).toBe(false);
  });
});

describe('agentsEndpointSchema', () => {
  it('limits the secrets of an agent, also where only one limit is set', () => {
    expect(agentsEndpointSchema.parse({}).secrets).toBeUndefined();
    expect(agentsEndpointSchema.parse({ secrets: { maxPerAgent: 3 } }).secrets).toEqual({
      maxPerAgent: 3,
      maxNoteLength: 300,
    });
    expect(agentsEndpointSchema.safeParse({ secrets: { maxPerAgent: 21 } }).success).toBe(false);
  });

  it('parses the stable prompt context setting, off by default', () => {
    expect(agentsEndpointSchema.parse({ promptCache: {} }).promptCache?.stableContext).toBe(false);
    expect(
      agentsEndpointSchema.parse({ promptCache: { stableContext: true } }).promptCache
        ?.stableContext,
    ).toBe(true);
  });

  it('defaults and bounds Code API upload recovery controls', () => {
    expect(agentsEndpointSchema.parse({}).codeApiUploadConcurrency).toBe(3);
    expect(
      agentsEndpointSchema.parse({ codeApiUploadConcurrency: 8 }).codeApiUploadConcurrency,
    ).toBe(8);
    expect(agentsEndpointSchema.safeParse({ codeApiUploadConcurrency: 0 }).success).toBe(false);
    expect(agentsEndpointSchema.safeParse({ codeApiUploadConcurrency: 101 }).success).toBe(false);
    expect(agentsEndpointSchema.parse({}).codeApiMaxRetryWaitMs).toBe(20_000);
    expect(
      agentsEndpointSchema.parse({ codeApiMaxRetryWaitMs: 60_000 }).codeApiMaxRetryWaitMs,
    ).toBe(60_000);
    expect(agentsEndpointSchema.safeParse({ codeApiMaxRetryWaitMs: -1 }).success).toBe(false);
    expect(agentsEndpointSchema.safeParse({ codeApiMaxRetryWaitMs: 300_001 }).success).toBe(false);
    expect(agentsEndpointSchema.parse({}).codeApiTooLargeCacheTtlMs).toBe(900_000);
    expect(
      agentsEndpointSchema.parse({ codeApiTooLargeCacheTtlMs: 0 }).codeApiTooLargeCacheTtlMs,
    ).toBe(0);
    expect(agentsEndpointSchema.safeParse({ codeApiTooLargeCacheTtlMs: -1 }).success).toBe(false);
    expect(agentsEndpointSchema.safeParse({ codeApiTooLargeCacheTtlMs: 86_400_001 }).success).toBe(
      false,
    );
    expect(agentsEndpointSchema.parse({}).codeApiTooLargeCacheMaxEntries).toBe(1_024);
    expect(
      agentsEndpointSchema.parse({ codeApiTooLargeCacheMaxEntries: 2_048 })
        .codeApiTooLargeCacheMaxEntries,
    ).toBe(2_048);
    expect(agentsEndpointSchema.safeParse({ codeApiTooLargeCacheMaxEntries: 0 }).success).toBe(
      false,
    );
    expect(
      agentsEndpointSchema.safeParse({ codeApiTooLargeCacheMaxEntries: 100_001 }).success,
    ).toBe(false);
  });

  describe('avatarRefresh', () => {
    const parse = (avatarRefresh: unknown) => agentsEndpointSchema.safeParse({ avatarRefresh });

    it('leaves a deployment that sets nothing on the limits the refresh always ran under', () => {
      expect(agentsEndpointSchema.parse({}).avatarRefresh).toBeUndefined();
      expect(agentsEndpointSchema.parse({ avatarRefresh: {} }).avatarRefresh).toEqual({
        maxAgents: DEFAULT_AVATAR_REFRESH_MAX_AGENTS,
        batchSize: DEFAULT_AVATAR_REFRESH_BATCH_SIZE,
        coverageTtlMs: DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS,
        coverageLimit: DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT,
      });
      expect(DEFAULT_AVATAR_REFRESH_MAX_AGENTS).toBe(1000);
      expect(DEFAULT_AVATAR_REFRESH_BATCH_SIZE).toBe(20);
      expect(DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS).toBe(30 * 60 * 1000);
      expect(DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT).toBe(1000);
    });

    it('accepts custom values and fills the keys left out with their defaults', () => {
      expect(
        parse({ maxAgents: 50, batchSize: 5, coverageTtlMs: 3_600_000, coverageLimit: 200 }).data
          ?.avatarRefresh,
      ).toEqual({ maxAgents: 50, batchSize: 5, coverageTtlMs: 3_600_000, coverageLimit: 200 });
      expect(parse({ batchSize: 5 }).data?.avatarRefresh).toEqual({
        maxAgents: DEFAULT_AVATAR_REFRESH_MAX_AGENTS,
        batchSize: 5,
        coverageTtlMs: DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS,
        coverageLimit: DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT,
      });
    });

    it.each([
      ['maxAgents', 1],
      ['maxAgents', 1_000],
      ['batchSize', 1],
      ['batchSize', 1_000],
      ['coverageTtlMs', 1],
      ['coverageTtlMs', 604_800_000],
    ])('accepts %s at its bound of %s', (field, value) => {
      expect(parse({ [field]: value }).success).toBe(true);
    });

    it.each([
      ['maxAgents', 0],
      ['maxAgents', -1],
      ['maxAgents', 1.5],
      ['maxAgents', 1_001],
      ['batchSize', 0],
      ['batchSize', -20],
      ['batchSize', 2.5],
      ['batchSize', 1_001],
      ['coverageTtlMs', 0],
      ['coverageTtlMs', -1],
      ['coverageTtlMs', 1_500.5],
      ['coverageTtlMs', 604_800_001],
      ['coverageTtlMs', '30m'],
      ['maxAgents', '1000'],
      ['batchSize', null],
      ['coverageTtlMs', Number.NaN],
    ])('rejects %s of %p', (field, value) => {
      expect(parse({ [field]: value }).success).toBe(false);
    });

    it('rejects an invalid limit through the whole configuration', () => {
      const parseConfig = (avatarRefresh: unknown) =>
        configSchema.safeParse({ version: '1.3.18', endpoints: { agents: { avatarRefresh } } });

      expect(parseConfig({ maxAgents: 10, batchSize: 2, coverageTtlMs: 60_000 }).success).toBe(
        true,
      );
      expect(parseConfig({ batchSize: 0 }).success).toBe(false);
    });

    it('documents the same defaults in librechat.example.yaml', () => {
      const example = readFileSync(join(__dirname, '../../../librechat.example.yaml'), 'utf8');
      const start = example.indexOf('avatarRefresh:');
      expect(start).toBeGreaterThan(-1);
      const documented = example.slice(start);
      const defaults = agentsEndpointSchema.parse({ avatarRefresh: {} }).avatarRefresh ?? {};

      expect(Object.keys(defaults).sort()).toEqual([
        'batchSize',
        'coverageLimit',
        'coverageTtlMs',
        'maxAgents',
      ]);
      for (const [key, value] of Object.entries(defaults)) {
        expect(documented).toMatch(new RegExp(`^\\s*#\\s+${key}: ${value}$`, 'm'));
      }
    });
  });

  it('accepts a non-empty stateful code environment allowlist', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: { allowedEnvironments: ['user', 'agent-user'] },
    });

    expect(result.success).toBe(true);
  });

  it.each([0, 5, 1000])('accepts a personal worker ceiling of %i', (maxPerUser) => {
    const principalWorkers = { enabled: true, maxPerUser };
    const result = agentsEndpointSchema.parse({
      statefulCodeSessions: { allowedEnvironments: ['user'], principalWorkers },
    });
    expect(result.statefulCodeSessions?.principalWorkers).toEqual(principalWorkers);
  });

  it.each([
    [{}, true],
    [{ enabled: false }, false],
  ])('reads browser setup %j as on unless it is switched off', (browserSetup, enabled) => {
    const result = agentsEndpointSchema.parse({
      statefulCodeSessions: { allowedEnvironments: ['user'], principalWorkers: { browserSetup } },
    });
    const parsed = result.statefulCodeSessions?.principalWorkers?.browserSetup;
    expect(parsed).toMatchObject({
      enabled,
      maxPending: 128,
      readyWaitMs: 1000,
      readyCacheMs: 300000,
    });
    expect(parsed).not.toHaveProperty('instance');
  });

  it.each([-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid personal worker ceiling %s',
    (maxPerUser) => {
      expect(
        agentsEndpointSchema.safeParse({
          statefulCodeSessions: {
            allowedEnvironments: ['user'],
            principalWorkers: { maxPerUser },
          },
        }).success,
      ).toBe(false);
    },
  );

  it('accepts uniquely named execution environments with exactly one default', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'managed',
            name: 'Managed',
            type: 'managed',
            baseURL: 'https://code.example.com/v1',
            default: true,
          },
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it.each([
    'ftp://code.example.com/v1',
    'https://code.example.com/v1?',
    'https://code.example.com/v1?token=secret',
    'https://code.example.com/v1#',
    'https://code.example.com/v1#fragment',
  ])('rejects a non-base execution environment URL: %s', (baseURL) => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL,
            default: true,
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('normalizes surrounding whitespace in an execution environment URL', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: '  https://bridge.example.com/v1/  ',
            default: true,
          },
        ],
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.statefulCodeSessions?.environments?.[0]?.baseURL).toBe(
        'https://bridge.example.com/v1/',
      );
    }
  });

  it('accepts deployment-owned pairing configuration for an attached environment', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            default: true,
            owner: 'deployment',
            pairing: {
              workerId: 'vm-1',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.statefulCodeSessions?.environments?.[0]).toMatchObject({
        owner: 'deployment',
        pairing: {
          workerId: 'vm-1',
          tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
        },
      });
    }
  });

  it('accepts a principal-owned environment without deployment pairing metadata', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'personal-vm',
            name: 'Personal VM',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            owner: 'principal',
            default: true,
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it('accepts a principal-worker control plane without a singleton worker', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'personal-code-control-plane',
            name: 'Personal Code',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            pairing: {
              allowPrincipalWorkers: true,
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects a pairing-only control plane as the execution default', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'personal-code-control-plane',
            name: 'Personal Code',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            default: true,
            pairing: {
              allowPrincipalWorkers: true,
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects conflicting direct and pairing worker routes', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            default: true,
            workerId: 'direct-worker',
            pairing: {
              workerId: 'paired-worker',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects pairing metadata on a principal-owned environment', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'personal-vm',
            name: 'Personal VM',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            owner: 'principal',
            pairing: {
              workerId: 'vm-1',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects pairing configuration without a singleton or principal workers', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: [
          {
            id: 'invalid-control-plane',
            name: 'Invalid',
            type: 'attached',
            baseURL: 'https://bridge.example.com/v1',
            default: true,
            pairing: { tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN' },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects pairing configuration for a managed environment', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'managed',
            name: 'Managed',
            type: 'managed',
            baseURL: 'https://code.example.com/v1',
            default: true,
            pairing: {
              workerId: 'vm-1',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects pairing over insecure non-loopback transport', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: 'http://bridge.example.com/v1',
            default: true,
            pairing: {
              workerId: 'vm-1',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });

  it('allows loopback HTTP pairing for local development', () => {
    const result = agentsEndpointSchema.safeParse({
      statefulCodeSessions: {
        allowedEnvironments: ['conversation'],
        environments: [
          {
            id: 'attached-vm',
            name: 'Attached VM',
            type: 'attached',
            baseURL: 'http://127.0.0.1:23112/v1',
            default: true,
            pairing: {
              workerId: 'vm-1',
              tokenEnv: 'CODE_BRIDGE_ADMIN_TOKEN',
            },
          },
        ],
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects ambiguous execution environment routing', () => {
    const environment = {
      id: 'attached-vm',
      name: 'Attached VM',
      type: 'attached',
      baseURL: 'https://bridge.example.com/v1',
    } as const;
    const parse = (environments: unknown[]) =>
      agentsEndpointSchema.safeParse({
        statefulCodeSessions: {
          allowedEnvironments: ['conversation'],
          environments,
        },
      });

    expect(parse([environment]).success).toBe(false);
    expect(parse([{ ...environment, default: true }, { ...environment }]).success).toBe(false);
  });

  it('defaults maxSubagents to MAX_SUBAGENTS and validates its bounds', () => {
    const omitted = agentsEndpointSchema.safeParse({});
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.maxSubagents).toBe(MAX_SUBAGENTS);
    }

    const raised = agentsEndpointSchema.safeParse({ maxSubagents: MAX_SUBAGENTS + 10 });
    expect(raised.success).toBe(true);
    if (raised.success) {
      expect(raised.data.maxSubagents).toBe(MAX_SUBAGENTS + 10);
    }

    expect(agentsEndpointSchema.safeParse({ maxSubagents: 0 }).success).toBe(false);
    expect(agentsEndpointSchema.safeParse({ maxSubagents: 2.5 }).success).toBe(false);
    expect(
      agentsEndpointSchema.safeParse({ maxSubagents: MAX_SUBAGENTS_CEILING + 1 }).success,
    ).toBe(false);
  });

  it('leaves subagentSelfNesting on unless it is turned off', () => {
    const omitted = agentsEndpointSchema.safeParse({});
    expect(omitted.success && omitted.data.subagentSelfNesting).toBe(true);

    const off = agentsEndpointSchema.safeParse({ subagentSelfNesting: false });
    expect(off.success && off.data.subagentSelfNesting).toBe(false);

    expect(agentsEndpointSchema.safeParse({ subagentSelfNesting: 'no' }).success).toBe(false);
  });

  it('rejects empty or unknown stateful code environment allowlists', () => {
    expect(
      agentsEndpointSchema.safeParse({
        statefulCodeSessions: { allowedEnvironments: [] },
      }).success,
    ).toBe(false);
    expect(
      agentsEndpointSchema.safeParse({
        statefulCodeSessions: { allowedEnvironments: ['agent'] },
      }).success,
    ).toBe(false);
  });

  it('does not accept baseURL', () => {
    const result = agentsEndpointSchema.safeParse({
      baseURL: 'https://example.com',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('baseURL');
    }
  });

  it('allows explicitly disabled remote OIDC auth without issuer', () => {
    const result = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: false,
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('requires a valid issuer when remote OIDC auth is enabled', () => {
    const missingIssuer = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            audience: 'remote-agent-api',
          },
        },
      },
    });
    const invalidIssuer = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'my-realm',
            audience: 'remote-agent-api',
          },
        },
      },
    });

    expect(missingIssuer.success).toBe(false);
    expect(invalidIssuer.success).toBe(false);
  });

  it('requires an audience when remote OIDC auth is enabled', () => {
    const result = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'https://auth.example.com',
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('requires HTTPS remote OIDC issuer and JWKS URLs outside localhost', () => {
    const insecureIssuer = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'http://auth.example.com',
            audience: 'remote-agent-api',
          },
        },
      },
    });
    const insecureJwksUri = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'https://auth.example.com',
            audience: 'remote-agent-api',
            jwksUri: 'http://auth.example.com/jwks',
          },
        },
      },
    });

    expect(insecureIssuer.success).toBe(false);
    expect(insecureJwksUri.success).toBe(false);
  });

  it('allows localhost HTTP remote OIDC URLs for development', () => {
    const result = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'http://localhost:8080/realms/test',
            audience: 'remote-agent-api',
            jwksUri: 'http://127.0.0.1:8080/realms/test/protocol/openid-connect/certs',
          },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('requires space-separated remote OIDC scopes', () => {
    const result = agentsEndpointSchema.safeParse({
      remoteApi: {
        auth: {
          oidc: {
            enabled: true,
            issuer: 'https://auth.example.com',
            audience: 'remote-agent-api',
            scope: 'remote_agent,admin',
          },
        },
      },
    });

    expect(result.success).toBe(false);
  });
});

describe('side call model parameters', () => {
  const fields = [
    'titleModelParameters',
    'activityModelParameters',
    'activityPhaseModelParameters',
    'reasoningLabelModelParameters',
  ] as const;
  const accepted = {
    temperature: 0.2,
    top_p: 0.5,
    topP: 0.5,
    topK: 5,
    frequency_penalty: 0,
    presence_penalty: 0,
    stop: ['X'],
    max_tokens: 100,
    maxTokens: 100,
    maxOutputTokens: 100,
    reasoning_effort: 'none',
    verbosity: 'low',
    useResponsesApi: false,
    effort: 'low',
    thinking: false,
    thinkingBudget: 1024,
    thinkingLevel: 'low',
  };
  const azure = { groups: [{ group: 'g', apiKey: 'k', models: { 'gpt-4': true } }] };

  it.each(fields)('accepts every listed setting in %s, on Azure and under `all` too', (field) => {
    const block = { [field]: accepted };
    expect(baseEndpointSchema.parse(block)[field]).toEqual(accepted);
    expect(azureEndpointSchema.parse({ ...azure, ...block })[field]).toEqual(accepted);
    const config = configSchema.parse({ version: '1.0.0', endpoints: { all: block } });
    expect(config.endpoints?.all?.[field]).toEqual(accepted);
  });

  it.each([
    ['model', 'gpt-4o'],
    ['region', 'us-east-1'],
    ['baseURL', 'https://example.com'],
    ['apiKey', 'key'],
    ['headers', {}],
    ['additionalModelRequestFields', {}],
    ['reasoning_efort', 'none'],
  ])('refuses %s', (key, value) => {
    for (const field of fields) {
      const block = { [field]: { [key]: value } };
      expect(baseEndpointSchema.safeParse(block).success).toBe(false);
      expect(azureEndpointSchema.safeParse({ ...azure, ...block }).success).toBe(false);
      expect(configSchema.safeParse({ version: '1.0.0', endpoints: { all: block } }).success).toBe(
        false,
      );
    }
  });
});

describe('azureEndpointSchema', () => {
  it('silently strips plugins field', () => {
    const result = azureEndpointSchema.safeParse({
      groups: [
        {
          group: 'test-group',
          apiKey: 'test-key',
          models: { 'gpt-4': true },
        },
      ],
      plugins: true,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty('plugins');
    }
  });

  it('accepts nested addParams in azure groups', () => {
    const result = azureEndpointSchema.safeParse({
      groups: [
        {
          group: 'test-group',
          apiKey: 'test-key',
          models: { 'gpt-4': true },
          addParams: {
            provider: {
              only: ['z-ai'],
            },
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.groups[0].addParams).toEqual({
        provider: {
          only: ['z-ai'],
        },
      });
    }
  });

  it('accepts boolean web_search in azure addParams', () => {
    const result = azureEndpointSchema.safeParse({
      groups: [
        {
          group: 'test-group',
          apiKey: 'test-key',
          models: { 'gpt-4': true },
          addParams: {
            provider: {
              only: ['z-ai'],
            },
            web_search: false,
          },
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects non-boolean web_search objects in azure addParams', () => {
    const result = azureEndpointSchema.safeParse({
      groups: [
        {
          group: 'test-group',
          apiKey: 'test-key',
          models: { 'gpt-4': true },
          addParams: {
            provider: {
              only: ['z-ai'],
            },
            web_search: {
              enabled: true,
            },
          },
        },
      ],
    });
    expect(result.success).toBe(false);
  });
});

describe('fileStorageSchema', () => {
  const validStrategies = [
    FileSources.local,
    FileSources.firebase,
    FileSources.s3,
    FileSources.azure_blob,
  ];
  const invalidStrategies = [
    FileSources.openai,
    FileSources.azure,
    FileSources.vectordb,
    FileSources.execute_code,
    FileSources.mistral_ocr,
    FileSources.azure_mistral_ocr,
    FileSources.vertexai_mistral_ocr,
    FileSources.text,
    FileSources.document_parser,
  ];

  for (const strategy of validStrategies) {
    it(`accepts storage strategy "${strategy}"`, () => {
      expect(fileStorageSchema.safeParse(strategy).success).toBe(true);
    });
  }

  for (const strategy of invalidStrategies) {
    it(`rejects processing strategy "${strategy}"`, () => {
      expect(fileStorageSchema.safeParse(strategy).success).toBe(false);
    });
  }
});

describe('fileStrategiesSchema', () => {
  it('accepts valid storage strategies for all sub-fields', () => {
    const result = fileStrategiesSchema.safeParse({
      default: FileSources.s3,
      avatar: FileSources.local,
      image: FileSources.firebase,
      document: FileSources.azure_blob,
    });
    expect(result.success).toBe(true);
  });

  it('rejects processing strategies in sub-fields', () => {
    const result = fileStrategiesSchema.safeParse({
      default: FileSources.vectordb,
    });
    expect(result.success).toBe(false);
  });
});

describe('configSchema fileStrategy', () => {
  it('rejects a processing strategy as fileStrategy', () => {
    const result = configSchema.safeParse({ version: '1.3.7', fileStrategy: FileSources.vectordb });
    expect(result.success).toBe(false);
  });

  it('defaults fileStrategy to local when absent', () => {
    const result = configSchema.safeParse({ version: '1.3.7' });
    expect(result.success).toBe(true);
    expect(result.data?.fileStrategy).toBe(FileSources.local);
  });
});

describe('file trash cleanup and write limits', () => {
  it('defaults to a 24-hour abandoned-claim lease and four concurrent writes', () => {
    expect(configSchema.parse({ version: '1.3.7' })).toMatchObject({
      fileTrashPurgeLeaseHours: 24,
      fileTrashWriteConcurrency: 4,
    });
  });
  it('loads independent cleanup and write limits', () => {
    const options = { fileTrashPurgeLeaseHours: 12, fileTrashWriteConcurrency: 2 };
    expect(configSchema.parse({ version: '1.3.7', ...options })).toMatchObject(options);
  });
  it.each([
    { fileTrashPurgeLeaseHours: 25 },
    { fileTrashPurgeLeaseHours: 0 },
    { fileTrashWriteConcurrency: 0 },
    { fileTrashWriteConcurrency: 1.5 },
  ])('rejects invalid limits %p', (options) => {
    expect(configSchema.safeParse({ version: '1.3.7', ...options }).success).toBe(false);
  });
});

describe('configSchema fileTrashPurgeIntervalHours', () => {
  it.each([
    [undefined, 24],
    [1, 1],
    [12, 12],
    [24, 24],
  ])('loads %p as %p hours', (fileTrashPurgeIntervalHours, expected) => {
    expect(
      configSchema.parse({ version: '1.3.7', fileTrashPurgeIntervalHours })
        .fileTrashPurgeIntervalHours,
    ).toBe(expected);
  });
  it.each([0, 1.5, 25])(
    'rejects %p hours with the invalid field name',
    (fileTrashPurgeIntervalHours) => {
      const result = configSchema.safeParse({ version: '1.3.7', fileTrashPurgeIntervalHours });
      expect(result.error?.issues[0].path).toEqual(['fileTrashPurgeIntervalHours']);
    },
  );
});

describe('configSchema fileListLimit', () => {
  it('defaults fileListLimit to 100 for existing configurations', () => {
    const result = configSchema.parse({ version: '1.3.7' });
    expect(result.fileListLimit).toBe(100);
  });

  it('accepts a positive integer override', () => {
    const result = configSchema.safeParse({ version: '1.3.7', fileListLimit: 250 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.fileListLimit).toBe(250);
    }
  });

  it.each([0, -1, 1.5])('rejects invalid fileListLimit %p', (fileListLimit) => {
    expect(configSchema.safeParse({ version: '1.3.7', fileListLimit }).success).toBe(false);
  });
});

describe('configSchema fileSearchMaxLength', () => {
  it('defaults fileSearchMaxLength to 500 for existing configurations', () => {
    const result = configSchema.parse({ version: '1.3.7' });
    expect(result.fileSearchMaxLength).toBe(500);
  });

  it('accepts a positive integer override', () => {
    const result = configSchema.safeParse({ version: '1.3.7', fileSearchMaxLength: 1000 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.fileSearchMaxLength).toBe(1000);
    }
  });

  it.each([0, -1, 1.5])('rejects invalid fileSearchMaxLength %p', (fileSearchMaxLength) => {
    expect(configSchema.safeParse({ version: '1.3.7', fileSearchMaxLength }).success).toBe(false);
  });
});

describe('configSchema skillSync', () => {
  it.each([
    { paths: ['skills/internal'], groups: ['employees'] },
    { paths: ['skills/shared'], groups: [] },
  ])('accepts configurable audience rules %j', (rule) => {
    const result = configSchema.safeParse({
      version: '1.3.13',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'test',
              owner: 'example',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'test',
              sharePublicly: false,
              sharingRules: [rule],
            },
          ],
        },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.skillSync?.github?.sources[0].sharingRules).toEqual([rule]);
  });
  it.each([
    { sharePublicly: true, sharingRules: [{ paths: ['skills'], groups: ['employees'] }] },
    {
      sharePublicly: false,
      sharingRules: [{ paths: ['skills'], groups: ['employees', 'employees'] }],
    },
    { sharePublicly: false, sharingRules: [{ paths: ['../private'], groups: ['employees'] }] },
    { sharePublicly: false, sharingRules: [{ paths: ['skills', 'skills/internal'], groups: [] }] },
    { sharePublicly: false, sharingRules: [{ paths: ['skills'], groups: [''] }] },
  ])('rejects invalid audience rules %j', (fields) => {
    expect(
      configSchema.safeParse({
        version: '1.3.13',
        skillSync: {
          github: {
            enabled: true,
            sources: [
              {
                id: 'test',
                owner: 'example',
                repo: 'skills',
                paths: ['skills'],
                credentialKey: 'test',
                ...fields,
              },
            ],
          },
        },
      }).success,
    ).toBe(false);
  });

  it.each([undefined, true, false])('accepts source sharePublicly=%s', (sharePublicly) => {
    const result = configSchema.safeParse({
      version: '1.3.13',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'skills',
              owner: 'example',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills',
              sharePublicly,
            },
          ],
        },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.skillSync?.github?.sources[0]?.sharePublicly).toBe(sharePublicly);
  });

  it.each(['false', 0, null])('rejects non-boolean source sharePublicly=%s', (sharePublicly) => {
    const result = configSchema.safeParse({
      version: '1.3.13',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'skills',
              owner: 'example',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills',
              sharePublicly,
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('accepts a GitHub skill sync source with explicit paths and credential key', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          intervalMinutes: 60,
          runOnStartup: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              ref: 'main',
              paths: ['skills', '.'],
              credentialKey: 'github-skills-prod',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.skillSync?.github?.sources[0]?.paths).toEqual(['skills', '']);
    expect(result.data?.skillSync?.github?.sources[0]?.skillDiscoveryDepth).toBeUndefined();
  });

  it('accepts a GitHub skill sync source with an env-backed token and discovery depth', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'mattpocock-skills',
              owner: 'mattpocock',
              repo: 'skills',
              paths: ['skills'],
              skillDiscoveryDepth: 3,
              token: '${GITHUB_SKILLS_TOKEN}',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.skillSync?.github?.sources[0]?.token).toBe('${GITHUB_SKILLS_TOKEN}');
    expect(result.data?.skillSync?.github?.sources[0]?.skillDiscoveryDepth).toBe(3);
  });

  it('accepts an optional tenantId on a GitHub skill sync source', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
              tenantId: 'tenant-a',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.skillSync?.github?.sources[0]?.tenantId).toBe('tenant-a');
  });

  it('rejects the reserved system tenant id on a GitHub skill sync source', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
              tenantId: '__SYSTEM__',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects enabled GitHub skill sync without sources', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects GitHub skill sync intervals below five minutes', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          intervalMinutes: 4,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects GitHub skill sync intervals above the Node timer limit', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          intervalMinutes: SKILL_SYNC_MAX_INTERVAL_MINUTES + 1,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects unsafe GitHub skill sync paths and credential keys', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['../skills'],
              credentialKey: '../token',
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects GitHub skill sync sources without credentials or with literal tokens', () => {
    const missingCredential = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
            },
          ],
        },
      },
    });
    const literalToken = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              token: 'github_pat_secret',
            },
          ],
        },
      },
    });
    const duplicateCredentialSources = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
              token: '${GITHUB_SKILLS_TOKEN}',
            },
          ],
        },
      },
    });
    expect(missingCredential.success).toBe(false);
    expect(literalToken.success).toBe(false);
    expect(duplicateCredentialSources.success).toBe(false);
  });

  it('rejects GitHub skill sync discovery depths outside the allowed range', () => {
    const result = configSchema.safeParse({
      version: '1.3.11',
      skillSync: {
        github: {
          enabled: true,
          sources: [
            {
              id: 'librechat-skills',
              owner: 'LibreChat',
              repo: 'skills',
              paths: ['skills'],
              credentialKey: 'github-skills-prod',
              skillDiscoveryDepth: 11,
            },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects malformed GitHub skill sync refs during config validation', () => {
    const invalidRefs = [
      'feature branch',
      'release:2026',
      'bad?ref',
      'bad*ref',
      '[bad]',
      '@{upstream}',
      'main.lock',
    ];

    for (const ref of invalidRefs) {
      const result = configSchema.safeParse({
        version: '1.3.11',
        skillSync: {
          github: {
            enabled: true,
            sources: [
              {
                id: 'librechat-skills',
                owner: 'LibreChat',
                repo: 'skills',
                ref,
                paths: ['skills'],
                credentialKey: 'github-skills-prod',
              },
            ],
          },
        },
      });
      expect(result.success).toBe(false);
    }
  });

  it('accepts and normalizes an optional apiUrl on a GitHub skill sync source', () => {
    const cases: Array<[string, string]> = [
      ['https://github.example.com/api/v3', 'https://github.example.com/api/v3'],
      ['  https://github.example.com/api/v3/  ', 'https://github.example.com/api/v3'],
      ['https://github.example.com/api/v3///', 'https://github.example.com/api/v3'],
      ['https://api.github.com/', 'https://api.github.com'],
      ['https://api.acme.ghe.com', 'https://api.acme.ghe.com'],
      ['https://github.example.com:8443/api/v3/', 'https://github.example.com:8443/api/v3'],
    ];

    for (const [input, expected] of cases) {
      const result = configSchema.safeParse({
        version: '1.3.11',
        skillSync: {
          github: {
            enabled: true,
            sources: [
              {
                id: 'librechat-skills',
                owner: 'LibreChat',
                repo: 'skills',
                paths: ['skills'],
                credentialKey: 'github-skills-prod',
                apiUrl: input,
              },
            ],
          },
        },
      });
      expect(result.success).toBe(true);
      expect(result.data?.skillSync?.github?.sources[0]?.apiUrl).toBe(expected);
    }
  });

  it('rejects invalid or unsafe apiUrl values on a GitHub skill sync source', () => {
    const invalidUrls = [
      '',
      '   ',
      'not-a-url',
      'https://',
      'https:github.example.com/api/v3',
      'http://github.example.com/api/v3',
      'ftp://github.example.com/api/v3',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@github.example.com/api/v3',
      'https://user@github.example.com/api/v3',
      'https://@github.example.com/api/v3',
      'https://github.example.com/api/v3?foo=bar',
      'https://github.example.com/api/v3?',
      'https://github.example.com/api/v3#frag',
      'https://github.example.com/api/v3#',
      'https://github.example.com/api\\v3',
      'https://github.example.com/api/\nv3',
    ];

    for (const apiUrl of invalidUrls) {
      const result = configSchema.safeParse({
        version: '1.3.11',
        skillSync: {
          github: {
            enabled: true,
            sources: [
              {
                id: 'librechat-skills',
                owner: 'LibreChat',
                repo: 'skills',
                paths: ['skills'],
                credentialKey: 'github-skills-prod',
                apiUrl,
              },
            ],
          },
        },
      });
      expect(result.success).toBe(false);
    }
  });
});

describe('codeHighlightThrottleMs', () => {
  it('defaults to the one cadence the schema, the config defaults and the client fallback share', () => {
    expect(DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS).toBe(300);
    expect(interfaceSchema.parse({}).codeHighlightThrottleMs).toBe(
      DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS,
    );
    expect(getConfigDefaults().interface?.codeHighlightThrottleMs).toBe(
      DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS,
    );
    expect(normalizeCodeHighlightThrottleMs(undefined)).toBe(DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS);
  });

  it('accepts and normalizes the same range', () => {
    for (const value of [0, 1, 300, MAX_CODE_HIGHLIGHT_THROTTLE_MS]) {
      expect(
        interfaceSchema.parse({ codeHighlightThrottleMs: value }).codeHighlightThrottleMs,
      ).toBe(value);
      expect(normalizeCodeHighlightThrottleMs(value)).toBe(value);
    }
    for (const value of [-1, 1.5, MAX_CODE_HIGHLIGHT_THROTTLE_MS + 1, Number.NaN, '300']) {
      expect(interfaceSchema.safeParse({ codeHighlightThrottleMs: value }).success).toBe(false);
      expect(normalizeCodeHighlightThrottleMs(value)).toBe(DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS);
    }
  });

  it('documents the same default in librechat.example.yaml', () => {
    const example = readFileSync(join(__dirname, '../../../librechat.example.yaml'), 'utf8');
    expect(example).toContain(`(default: ${DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS} ms)`);
    expect(example).toContain(`# codeHighlightThrottleMs: ${DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS}\n`);
  });
});

describe('interfaceSchema', () => {
  it('accepts independent retention periods', () => {
    expect(
      interfaceSchema.parse({
        retentionMode: RetentionMode.ALL,
        temporaryChatRetention: 1,
        generalChatRetention: 2160,
      }),
    ).toMatchObject({
      temporaryChatRetention: 1,
      generalChatRetention: 2160,
    });
    expect(interfaceSchema.parse({})).not.toHaveProperty('generalChatRetention');
  });

  it.each([0, 8761, '2160', null])(
    'rejects invalid general retention: %s',
    (generalChatRetention) => {
      expect(interfaceSchema.safeParse({ generalChatRetention }).success).toBe(false);
    },
  );

  it('accepts the welcome screen heading and footer settings', () => {
    expect(
      interfaceSchema.parse({ landingHeading: 'greeting', landingFooter: false }),
    ).toMatchObject({ landingHeading: 'greeting', landingFooter: false });
    expect(interfaceSchema.parse({})).not.toHaveProperty('landingHeading');
    expect(interfaceSchema.safeParse({ landingHeading: 'name' }).success).toBe(false);
    expect(interfaceSchema.safeParse({ landingFooter: 'false' }).success).toBe(false);
    expect(interfaceSchema.parse({ landingFooter: 'composer' }).landingFooter).toBe('composer');
  });

  it('accepts the conversation icons setting', () => {
    expect(interfaceSchema.parse({ conversationIcons: false }).conversationIcons).toBe(false);
    expect(interfaceSchema.parse({})).not.toHaveProperty('conversationIcons');
    expect(interfaceSchema.safeParse({ conversationIcons: 'false' }).success).toBe(false);
  });

  it('accepts the message author setting', () => {
    expect(interfaceSchema.parse({ messageAuthor: 'whenDifferent' }).messageAuthor).toBe(
      'whenDifferent',
    );
    expect(interfaceSchema.parse({})).not.toHaveProperty('messageAuthor');
    expect(interfaceSchema.safeParse({ messageAuthor: 'never' }).success).toBe(false);
  });

  it('silently strips removed legacy fields', () => {
    const result = interfaceSchema.parse({
      endpointsMenu: true,
      sidePanel: true,
      modelSelect: false,
    });
    expect(result).not.toHaveProperty('endpointsMenu');
    expect(result).not.toHaveProperty('sidePanel');
    expect(result.modelSelect).toBe(false);
  });

  it('accepts retainAgentFiles with all-data retention', () => {
    const result = interfaceSchema.parse({
      retentionMode: RetentionMode.ALL,
      retainAgentFiles: true,
    });

    expect(result.retentionMode).toBe(RetentionMode.ALL);
    expect(result.retainAgentFiles).toBe(true);
  });

  it('accepts defaultPinnedTools as a string array', () => {
    const result = interfaceSchema.parse({
      defaultPinnedTools: ['artifacts', 'execute_code', 'mcp'],
    });

    expect(result.defaultPinnedTools).toEqual(['artifacts', 'execute_code', 'mcp']);
  });

  it('leaves defaultPinnedTools undefined when not provided', () => {
    const result = interfaceSchema.parse({ modelSelect: true });

    expect(result.defaultPinnedTools).toBeUndefined();
  });

  it('accepts the ephemeral retention mode', () => {
    const result = interfaceSchema.parse({ retentionMode: RetentionMode.EPHEMERAL });
    expect(result.retentionMode).toBe(RetentionMode.EPHEMERAL);
    expect(RetentionMode.EPHEMERAL).toBe('ephemeral');
  });

  it('classifies ephemeral as forced-temporary, all-data retention', () => {
    expect(isAllDataRetention(RetentionMode.EPHEMERAL)).toBe(true);
    expect(isAllDataRetention(RetentionMode.ALL)).toBe(true);
    expect(isAllDataRetention(RetentionMode.TEMPORARY)).toBe(false);
    expect(isAllDataRetention(undefined)).toBe(false);

    expect(isForcedTemporaryRetention(RetentionMode.EPHEMERAL)).toBe(true);
    expect(isForcedTemporaryRetention(RetentionMode.ALL)).toBe(false);
    expect(isForcedTemporaryRetention(RetentionMode.TEMPORARY)).toBe(false);
    expect(isForcedTemporaryRetention(undefined)).toBe(false);
  });
});

describe('summarization compaction policy', () => {
  it.each([
    { threshold: 0.85 },
    { threshold: 1 },
    { threshold: false },
    { overflowRecovery: false },
  ])('accepts %j', (compaction) => {
    expect(summarizationConfigSchema.safeParse({ compaction }).success).toBe(true);
  });

  it.each([{ threshold: 0 }, { threshold: 1.5 }, { threshold: true }, { overflowRecovery: 'no' }])(
    'rejects %j',
    (compaction) => {
      expect(summarizationConfigSchema.safeParse({ compaction }).success).toBe(false);
    },
  );
});

describe('summarizationTriggerSchema', () => {
  it.each([
    ['token_ratio', 0.8],
    ['remaining_tokens', 500],
    ['messages_to_refine', 4],
  ] as const)('accepts documented trigger type "%s" with a sensible value', (type, value) => {
    const result = summarizationTriggerSchema.safeParse({ type, value });
    expect(result.success).toBe(true);
  });

  it('rejects the legacy/typoed "token_count" trigger type', () => {
    const result = summarizationTriggerSchema.safeParse({
      type: 'token_count',
      value: 8000,
    });
    expect(result.success).toBe(false);
  });

  it('rejects unknown trigger types', () => {
    const result = summarizationTriggerSchema.safeParse({
      type: 'never_heard_of_it',
      value: 1,
    });
    expect(result.success).toBe(false);
  });

  it('rejects negative values on any trigger type', () => {
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: -0.5 }).success).toBe(
      false,
    );
    expect(
      summarizationTriggerSchema.safeParse({ type: 'remaining_tokens', value: -1 }).success,
    ).toBe(false);
    expect(
      summarizationTriggerSchema.safeParse({ type: 'messages_to_refine', value: -1 }).success,
    ).toBe(false);
  });

  it('rejects zero for count-based triggers where it has no meaningful effect', () => {
    expect(
      summarizationTriggerSchema.safeParse({ type: 'remaining_tokens', value: 0 }).success,
    ).toBe(false);
    expect(
      summarizationTriggerSchema.safeParse({ type: 'messages_to_refine', value: 0 }).success,
    ).toBe(false);
  });

  it('rejects token_ratio values > 1 to catch the "80 meant as 80%" mistake', () => {
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: 80 }).success).toBe(
      false,
    );
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: 1.01 }).success).toBe(
      false,
    );
  });

  it('accepts token_ratio values at the inclusive 0 and 1 bounds per docs', () => {
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: 0 }).success).toBe(
      true,
    );
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: 1 }).success).toBe(
      true,
    );
  });

  it('allows remaining_tokens and messages_to_refine values above 1 (token/message counts)', () => {
    expect(
      summarizationTriggerSchema.safeParse({ type: 'remaining_tokens', value: 2000 }).success,
    ).toBe(true);
    expect(
      summarizationTriggerSchema.safeParse({ type: 'messages_to_refine', value: 20 }).success,
    ).toBe(true);
  });

  it('rejects non-finite values (Infinity, NaN) for every trigger type', () => {
    for (const type of ['token_ratio', 'remaining_tokens', 'messages_to_refine'] as const) {
      expect(summarizationTriggerSchema.safeParse({ type, value: Infinity }).success).toBe(false);
      expect(summarizationTriggerSchema.safeParse({ type, value: -Infinity }).success).toBe(false);
      expect(summarizationTriggerSchema.safeParse({ type, value: NaN }).success).toBe(false);
    }
  });

  it('requires integer values for count-based triggers', () => {
    expect(
      summarizationTriggerSchema.safeParse({ type: 'remaining_tokens', value: 500.5 }).success,
    ).toBe(false);
    expect(
      summarizationTriggerSchema.safeParse({ type: 'messages_to_refine', value: 2.5 }).success,
    ).toBe(false);
  });

  it('still allows fractional values for token_ratio', () => {
    expect(summarizationTriggerSchema.safeParse({ type: 'token_ratio', value: 0.8 }).success).toBe(
      true,
    );
  });

  it('parses inside the full summarization config', () => {
    const result = summarizationConfigSchema.safeParse({
      enabled: true,
      trigger: { type: 'token_ratio', value: 0.8 },
    });
    expect(result.success).toBe(true);
  });
});

describe('retainRecentConfigSchema', () => {
  it('accepts turn and token retention limits', () => {
    const result = retainRecentConfigSchema.safeParse({
      turns: 5,
      tokens: 40000,
    });

    expect(result.success).toBe(true);
  });

  it('rejects invalid turn and token retention limits', () => {
    expect(retainRecentConfigSchema.safeParse({ turns: -1 }).success).toBe(false);
    expect(retainRecentConfigSchema.safeParse({ turns: 21 }).success).toBe(false);
    expect(retainRecentConfigSchema.safeParse({ tokens: 0 }).success).toBe(false);
  });

  it('parses inside the full summarization config', () => {
    const result = summarizationConfigSchema.safeParse({
      enabled: true,
      retainRecent: { turns: 5, tokens: 40000 },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.retainRecent).toEqual({ turns: 5, tokens: 40000 });
    }
  });
});

describe('specsConfigSchema', () => {
  it('accepts an empty list (defaults applied)', () => {
    const result = specsConfigSchema.safeParse({ list: [] });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.list).toEqual([]);
      expect(result.data.enforce).toBe(false);
      expect(result.data.prioritize).toBe(true);
    }
  });

  it('defaults list to [] when omitted', () => {
    const result = specsConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.list).toEqual([]);
    }
  });

  it('accepts a populated list', () => {
    const result = specsConfigSchema.safeParse({
      enforce: true,
      list: [
        {
          name: 'spec-1',
          label: 'Spec 1',
          hideBadgeRow: true,
          softDefault: true,
          preset: { endpoint: EModelEndpoint.openAI },
          subagents: { enabled: true, allowSelf: true, agent_ids: ['agent_researcher'] },
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.list[0].hideBadgeRow).toBe(true);
      expect(result.data.list[0].softDefault).toBe(true);
      expect(result.data.list[0].subagents).toEqual({
        enabled: true,
        allowSelf: true,
        agent_ids: ['agent_researcher'],
      });
    }
  });

  it('still rejects null list', () => {
    const result = specsConfigSchema.safeParse({ list: null });
    expect(result.success).toBe(false);
  });

  /**
   * The endpoint is inferable from `agent_id`, so config validation must not
   * reject the spec before `materializeModelSpecEndpoints` can fill it in.
   */
  it('accepts an agent spec whose preset omits endpoint', () => {
    const result = specsConfigSchema.safeParse({
      list: [
        {
          name: 'agent-spec',
          label: 'Agent Spec',
          preset: { agent_id: 'agent_abc' },
        },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.list[0].preset.agent_id).toBe('agent_abc');
      expect(result.data.list[0].preset.endpoint).toBeUndefined();
    }
  });

  /** Omission is only legal when inferable — a preset naming no agent still needs the key. */
  it('rejects an endpoint-less preset that names no agent', () => {
    const result = specsConfigSchema.safeParse({
      list: [{ name: 'dead-spec', label: 'Dead Spec', preset: { model: 'gpt-4o' } }],
    });
    expect(result.success).toBe(false);
  });

  /** `endpoint: null` validated before the key became optional; it must keep validating. */
  it('still accepts an explicit null endpoint without an agent', () => {
    const result = specsConfigSchema.safeParse({
      list: [{ name: 'null-spec', label: 'Null Spec', preset: { endpoint: null } }],
    });
    expect(result.success).toBe(true);
  });

  /** Form-backed writers persist untouched fields as `''`, which names no agent. */
  it('rejects an endpoint-less preset whose agent_id is an empty string', () => {
    const result = specsConfigSchema.safeParse({
      list: [{ name: 'empty-agent', label: 'Empty Agent', preset: { agent_id: '' } }],
    });
    expect(result.success).toBe(false);
  });

  /**
   * An explicit `endpoint: null` is a statement, not an omission: such specs
   * validated and stayed inert before inference existed, and must remain so.
   */
  it('does not infer over an explicit null endpoint, even with an agent_id', () => {
    const parsed = specsConfigSchema.parse({
      list: [
        {
          name: 'null-agent-spec',
          label: 'Null Agent Spec',
          preset: { endpoint: null, agent_id: 'agent_abc' },
        },
      ],
    });

    const materialized = materializeModelSpecEndpoints(parsed);

    expect(materialized.list[0].preset.endpoint).toBeNull();
    expect(materialized).toBe(parsed);
  });

  it('materializes the inferred endpoint onto parsed agent specs', () => {
    const parsed = specsConfigSchema.parse({
      list: [
        { name: 'agent-spec', label: 'Agent Spec', preset: { agent_id: 'agent_abc' } },
        {
          name: 'explicit-spec',
          label: 'Explicit Spec',
          preset: { endpoint: EModelEndpoint.openAI, agent_id: 'agent_abc' },
        },
        { name: 'bare-spec', label: 'Bare Spec', preset: { endpoint: null } },
      ],
    });

    const materialized = materializeModelSpecEndpoints(parsed);

    expect(materialized.list[0].preset.endpoint).toBe(EModelEndpoint.agents);
    expect(materialized.list[1].preset.endpoint).toBe(EModelEndpoint.openAI);
    expect(materialized.list[1]).toBe(parsed.list[1]);
    expect(materialized.list[2].preset.endpoint).toBeNull();
  });

  it('returns the same object when every spec already has an endpoint', () => {
    const parsed = specsConfigSchema.parse({
      list: [{ name: 'spec', label: 'Spec', preset: { endpoint: EModelEndpoint.openAI } }],
    });
    expect(materializeModelSpecEndpoints(parsed)).toBe(parsed);
  });

  it('rejects model spec subagent ids above the shared cap', () => {
    const oversized = Array.from({ length: MAX_SUBAGENTS + 1 }, (_, i) => `agent_${i}`);
    const result = specsConfigSchema.safeParse({
      list: [
        {
          name: 'spec-1',
          label: 'Spec 1',
          preset: { endpoint: EModelEndpoint.openAI },
          subagents: { enabled: true, agent_ids: oversized },
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('validates model spec subagent ids against the configured cap', () => {
    const raised = Array.from({ length: MAX_SUBAGENTS + 5 }, (_, i) => `agent_${i}`);
    setMaxSubagents(MAX_SUBAGENTS + 10);
    const withinRaised = specsConfigSchema.safeParse({
      list: [
        {
          name: 'spec-1',
          label: 'Spec 1',
          preset: { endpoint: EModelEndpoint.openAI },
          subagents: { enabled: true, agent_ids: raised },
        },
      ],
    });
    setMaxSubagents(undefined);
    expect(withinRaised.success).toBe(true);
  });
});

describe('tModelSpecSchema localized label and description', () => {
  const baseSpec = {
    name: 'my-spec',
    preset: { endpoint: EModelEndpoint.openAI },
  };

  it('accepts a plain string label (backward compatible)', () => {
    const result = tModelSpecSchema.safeParse({ ...baseSpec, label: 'My Model' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.label).toBe('My Model');
    }
  });

  it('accepts a language-keyed object label', () => {
    const result = tModelSpecSchema.safeParse({
      ...baseSpec,
      label: { en: 'My Model', de: 'Mein Modell', fr: 'Mon modèle' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.label).toEqual({ en: 'My Model', de: 'Mein Modell', fr: 'Mon modèle' });
    }
  });

  it('accepts a plain string description (backward compatible)', () => {
    const result = tModelSpecSchema.safeParse({
      ...baseSpec,
      label: 'My Model',
      description: 'Best for complex tasks',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.description).toBe('Best for complex tasks');
    }
  });

  it('accepts a language-keyed object description', () => {
    const result = tModelSpecSchema.safeParse({
      ...baseSpec,
      label: 'My Model',
      description: { en: 'Best for complex tasks', de: 'Ideal für komplexe Aufgaben' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.description).toEqual({
        en: 'Best for complex tasks',
        de: 'Ideal für komplexe Aufgaben',
      });
    }
  });

  it('rejects a numeric label', () => {
    const result = tModelSpecSchema.safeParse({ ...baseSpec, label: 42 });
    expect(result.success).toBe(false);
  });

  it('rejects non-string values inside a localized label object', () => {
    const result = tModelSpecSchema.safeParse({ ...baseSpec, label: { en: 42 } });
    expect(result.success).toBe(false);
  });
});

describe('resolveLocalizedString', () => {
  it('returns plain strings as-is including empty string', () => {
    expect(resolveLocalizedString('Smart Assistant', 'de-DE', 'fallback')).toBe('Smart Assistant');
    expect(resolveLocalizedString('', 'de-DE', 'fallback')).toBe('');
  });

  it('returns fallback for null or undefined', () => {
    expect(resolveLocalizedString(undefined, 'en-US', 'fallback')).toBe('fallback');
    expect(resolveLocalizedString(null, 'en-US', 'fallback')).toBe('fallback');
  });

  it('resolves exact locale, case-insensitive locale, base language, en, then first non-empty value', () => {
    const localized = {
      'de-DE': 'Assistent (DE)',
      de: 'Assistent',
      en: 'Assistant',
      fr: 'Assistant FR',
    };
    expect(resolveLocalizedString(localized, 'de-DE', 'fb')).toBe('Assistent (DE)');
    expect(resolveLocalizedString(localized, 'de-AT', 'fb')).toBe('Assistent');
    expect(resolveLocalizedString(localized, 'de_AT', 'fb')).toBe('Assistent');
    expect(resolveLocalizedString(localized, 'es-ES', 'fb')).toBe('Assistant');
    expect(resolveLocalizedString({ 'de-de': 'Deutsch', de: 'Base' }, 'de-DE', 'fb')).toBe(
      'Deutsch',
    );
    expect(resolveLocalizedString({ fr: '', de: 'Deutsch' }, 'es-ES', 'fb')).toBe('Deutsch');
  });

  it('prefers exact region over normalized candidate locales, and normalized locales over base/en', () => {
    expect(
      resolveLocalizedString(
        { 'zh-TW': '台灣', 'zh-Hant': '繁體', zh: '中文', en: 'English' },
        ['zh-TW', 'zh-Hant'],
        'fb',
      ),
    ).toBe('台灣');
    expect(
      resolveLocalizedString(
        { 'zh-Hant': '繁體', zh: '中文', en: 'English' },
        ['zh-TW', 'zh-Hant'],
        'fb',
      ),
    ).toBe('繁體');
    expect(
      resolveLocalizedString({ 'zh-Hans': '简体', en: 'English' }, ['zh-CN', 'zh-Hans'], 'fb'),
    ).toBe('简体');
  });

  it('falls back when record is empty or all entries are empty, and ignores prototype keys', () => {
    expect(resolveLocalizedString({}, 'de-DE', 'fallback')).toBe('fallback');
    expect(resolveLocalizedString({ en: '', de: '' }, 'de-DE', 'fallback')).toBe('fallback');
    expect(resolveLocalizedString({ en: 'English' }, 'toString', 'fallback')).toBe('English');
    expect(resolveLocalizedString({ en: 'English' }, 'constructor', 'fallback')).toBe('English');
  });
});

describe('configSchema envDestinations', () => {
  const parse = (envDestinations: unknown) =>
    configSchema.safeParse({ version: '1.3.19', envDestinations }).success;

  it('lists addresses by variable name, and is set by librechat.yaml alone', () => {
    expect(parse({ GATEWAY_KEY: ['https://gateway.example.com/v1', '${GATEWAY_URL}'] })).toBe(true);
    expect(parse({ '${GATEWAY_KEY}': ['https://gateway.example.com'] })).toBe(false);
    expect(parse({ GATEWAY_KEY: [] })).toBe(false);
    expect(parse({ GATEWAY_KEY: 'https://gateway.example.com' })).toBe(false);
    expect(BASE_ONLY_CONFIG_SECTIONS).toContain('envDestinations');
  });
});

describe('configSchema langfuse', () => {
  it('accepts tenant Langfuse connection config', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        enabled: true,
        publicKey: 'pk-lf-tenant',
        secretKey: 'sk-lf-tenant',
        destination: 'eu',
      },
    });

    expect(result.success).toBe(true);
  });

  it('accepts an explicit tenant Langfuse opt-out', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        enabled: false,
      },
    });

    expect(result.success).toBe(true);
  });

  it('accepts custom Langfuse request headers', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        enabled: true,
        headers: {
          'CF-Access-Client-Id': 'proxy-client',
          'X-Proxy-Token': '${LANGFUSE_PROXY_TOKEN}',
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('preserves supported trace scopes and rejects unknown values', () => {
    const config = (scope: string) => ({ version: '1.3.7', langfuse: { trace: { scope } } });
    for (const scope of ['all', 'agents']) {
      expect(configSchema.parse(config(scope)).langfuse?.trace?.scope).toBe(scope);
    }
    expect(configSchema.safeParse(config('approved')).success).toBe(false);
  });

  it('accepts trace identity and metadata allowlists', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        trace: {
          userIdField: 'email',
          userMetadataFields: ['email', 'username', 'role', 'provider'],
          conversationMetadataFields: ['conversationId', 'endpoint', 'model', 'spec'],
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects trace fields outside the allowlists', () => {
    expect(
      configSchema.safeParse({
        version: '1.3.7',
        langfuse: { trace: { userIdField: 'password' } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.3.7',
        langfuse: { trace: { userMetadataFields: ['totpSecret'] } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        version: '1.3.7',
        langfuse: { trace: { conversationMetadataFields: ['text'] } },
      }).success,
    ).toBe(false);
  });

  it('rejects non-string Langfuse header values', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        headers: { 'X-Proxy-Token': 42 },
      },
    });

    expect(result.success).toBe(false);
  });

  it('accepts Langfuse privacy controls', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        privacy: {
          mode: 'metricsOnly',
          redactionText: '[CONTENT REDACTED]',
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects unknown Langfuse privacy modes and blank redaction text', () => {
    const unknownMode = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        privacy: { mode: 'redacted' },
      },
    });

    const blankRedactionText = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        privacy: { mode: 'metricsOnly', redactionText: '' },
      },
    });

    const whitespaceRedactionText = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        privacy: { mode: 'metricsOnly', redactionText: '   ' },
      },
    });

    expect(unknownMode.success).toBe(false);
    expect(blankRedactionText.success).toBe(false);
    expect(whitespaceRedactionText.success).toBe(false);
  });

  it('trims Langfuse privacy redaction text before storing it', () => {
    const result = configSchema.safeParse({
      version: '1.3.7',
      langfuse: {
        privacy: { mode: 'metricsOnly', redactionText: ' [private] ' },
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.langfuse?.privacy?.redactionText).toBe('[private]');
    }
  });

  it('accepts the protected trace modes and leaves the mode unset by default', () => {
    const parse = (protectedTraces?: object) =>
      configSchema.safeParse({ version: '1.3.7', langfuse: { protectedTraces } });

    for (const mode of ['masked', 'tenant', 'off']) {
      expect(parse({ mode }).success).toBe(true);
    }
    const limits = parse({ maxCharacters: 262_144, maxSpanCharacters: 16_777_216 });
    expect(limits.success).toBe(true);
    if (limits.success) {
      expect(limits.data.langfuse?.protectedTraces).toEqual({
        maxCharacters: 262_144,
        maxSpanCharacters: 16_777_216,
      });
    }
    expect(parse({}).success).toBe(true);
  });

  it.each([
    ['an unknown mode', { mode: 'full' }],
    ['an unknown field', { mode: 'masked', central: false }],
    ['a value limit above the maximum', { maxCharacters: 262_145 }],
    ['a value limit of zero', { maxCharacters: 0 }],
    ['a fractional value limit', { maxCharacters: 1.5 }],
    ['a span limit above the maximum', { maxSpanCharacters: 16_777_217 }],
  ])('rejects protected traces with %s', (_name, protectedTraces) => {
    expect(
      configSchema.safeParse({ version: '1.3.7', langfuse: { protectedTraces } }).success,
    ).toBe(false);
  });
});

describe('endpointSchema models.filter', () => {
  const base = {
    name: 'MyGateway',
    apiKey: 'gateway-key',
    baseURL: 'https://gateway.example.com/v1',
  };

  it('parses filter when declared and leaves it undefined otherwise', () => {
    const declared = endpointSchema.safeParse({
      ...base,
      models: { default: ['claude-sonnet-5'], fetch: true, filter: true },
    });
    const undeclared = endpointSchema.safeParse({
      ...base,
      models: { default: ['claude-sonnet-5'], fetch: true },
    });

    expect(declared.success && declared.data.models.filter).toBe(true);
    expect(undeclared.success).toBe(true);
    expect(undeclared.success && undeclared.data.models.filter).toBeUndefined();
  });
});

describe('interface.traceViewer', () => {
  it('accepts the documented fields and rejects out-of-range limits', () => {
    const parse = (traceViewer: Record<string, unknown>) =>
      interfaceSchema.safeParse({ traceViewer }).success;

    expect(
      parse({
        enabled: true,
        showInputOutput: true,
        showToolNames: true,
        maxRecords: 500,
        maxContentLength: 2000,
        requestsPerMinute: 10,
        requestTimeoutMs: 30_000,
      }),
    ).toBe(true);
    expect(parse({ showToolNames: 'yes' })).toBe(false);
    expect(parse({ requestTimeoutMs: 999 })).toBe(false);
    expect(parse({ requestTimeoutMs: 300_001 })).toBe(false);
    expect(parse({ maxRecords: 0 })).toBe(false);
    expect(parse({ maxRecords: 10_001 })).toBe(false);
    expect(parse({ maxContentLength: 1.5 })).toBe(false);
    expect(parse({ requestsPerMinute: 1001 })).toBe(false);
  });

  it('keeps the viewer off with the documented defaults when unset', () => {
    expect(resolveTraceViewerConfig(undefined)).toEqual(traceViewerDefaults);
    expect(interfaceSchema.parse({}).traceViewer).toBeUndefined();
  });

  it('names tool rounds from the tracing backend only when asked to', () => {
    expect(resolveTraceViewerConfig({ enabled: true }).showToolNames).toBe(false);
    expect(resolveTraceViewerConfig({ enabled: true, showToolNames: true }).showToolNames).toBe(
      true,
    );
  });

  it('re-validates overrides that bypassed the schema', () => {
    expect(
      resolveTraceViewerConfig({
        enabled: 'true',
        showInputOutput: 1,
        showToolNames: 'true',
        maxRecords: 50_000,
        maxContentLength: -5,
        requestsPerMinute: Number.NaN,
        requestTimeoutMs: 50,
      }),
    ).toEqual({
      enabled: false,
      showInputOutput: false,
      showToolNames: false,
      maxRecords: 10_000,
      maxContentLength: traceViewerDefaults.maxContentLength,
      requestsPerMinute: traceViewerDefaults.requestsPerMinute,
      requestTimeoutMs: traceViewerDefaults.requestTimeoutMs,
    });
  });
});

describe('interfaceSchema agentSelectorLimit', () => {
  it('defaults the unsearched agents selector list to ten entries', () => {
    const result = interfaceSchema.parse({});
    expect(result.agentSelectorLimit).toBe(10);
  });

  it('honors a deployment override and rejects out-of-bounds values', () => {
    expect(interfaceSchema.parse({ agentSelectorLimit: 25 }).agentSelectorLimit).toBe(25);
    expect(interfaceSchema.safeParse({ agentSelectorLimit: 0 }).success).toBe(false);
    expect(interfaceSchema.safeParse({ agentSelectorLimit: 101 }).success).toBe(false);
  });

  it('normalizes runtime values that bypassed the schema back into bounds', () => {
    expect(normalizeAgentSelectorLimit(25)).toBe(25);
    expect(normalizeAgentSelectorLimit(undefined)).toBe(10);
    expect(normalizeAgentSelectorLimit(0)).toBe(10);
    expect(normalizeAgentSelectorLimit(101)).toBe(10);
    expect(normalizeAgentSelectorLimit('10')).toBe(10);
  });
});

describe('balance refill mode', () => {
  test('keeps additive refill as the default for existing configurations', () => {
    expect(balanceSchema.parse({ autoRefillEnabled: true }).refillMode).toBe('add');
  });
  test('accepts weekly non-accumulating reset with percentage display', () => {
    expect(
      balanceSchema.parse({
        enabled: true,
        startBalance: 300000000,
        autoRefillEnabled: true,
        refillIntervalValue: 1,
        refillIntervalUnit: 'weeks',
        refillAmount: 300000000,
        refillMode: 'reset',
        display: 'percent',
      }),
    ).toMatchObject({ refillMode: 'reset', display: 'percent' });
  });
  test('rejects unsupported refill modes', () => {
    expect(balanceSchema.safeParse({ refillMode: 'rollover' }).success).toBe(false);
  });
});

describe('balance refill anchor', () => {
  test('is optional and keeps rolling periods by default', () => {
    expect(balanceSchema.parse({ autoRefillEnabled: true }).refillAnchor).toBeUndefined();
  });
  test('accepts an ISO timestamp with an explicit offset', () => {
    expect(
      balanceSchema.parse({
        refillMode: 'reset',
        refillIntervalValue: 1,
        refillIntervalUnit: 'weeks',
        refillAnchor: '2026-01-05T00:00:00-05:00',
      }).refillAnchor,
    ).toBe('2026-01-05T00:00:00-05:00');
  });
  test.each(['2026-01-05T00:00:00', 'monday', '2026-02-30T00:00:00Z'])(
    'rejects anchor %s',
    (refillAnchor) => {
      expect(balanceSchema.safeParse({ refillAnchor }).success).toBe(false);
    },
  );
  test.each([0, 1.5])('rejects anchored interval %s even for additive refill', (value) => {
    expect(
      balanceSchema.safeParse({
        refillMode: 'add',
        refillIntervalValue: value,
        refillAnchor: '2026-01-05T00:00:00Z',
      }).success,
    ).toBe(false);
  });
});

describe('reset interval validation', () => {
  test.each([0, -1, 0.5, 1.5])(
    'rejects reset interval %s while preserving additive settings',
    (refillIntervalValue) => {
      expect(balanceSchema.safeParse({ refillMode: 'reset', refillIntervalValue }).success).toBe(
        false,
      );
      expect(balanceSchema.safeParse({ refillMode: 'add', refillIntervalValue }).success).toBe(
        true,
      );
    },
  );
});

describe('passwordHashing config', () => {
  it.each([1, 4, 32])('accepts %s hash workers', (maxWorkers) => {
    expect(configSchema.shape.passwordHashing.parse({ maxWorkers })).toEqual({ maxWorkers });
  });

  it.each([0, 33, 1.5])('rejects %s hash workers', (maxWorkers) => {
    expect(configSchema.shape.passwordHashing.safeParse({ maxWorkers }).success).toBe(false);
  });
});

describe('outboundTimeoutsSchema', () => {
  it('accepts budgets within the Node timer range', () => {
    expect(outboundTimeoutsSchema.parse({ ragMs: 3_000, ocrMs: 2_147_483_647 })).toEqual({
      ragMs: 3_000,
      ocrMs: 2_147_483_647,
    });
  });

  it.each([0, -1, 1.5, 2_147_483_648])('rejects %s, which no timer could honor', (value) => {
    expect(outboundTimeoutsSchema.safeParse({ actionsMs: value }).success).toBe(false);
  });
});

describe('librechat.example.yaml Groq configuration', () => {
  it('uses active Groq models that validate against configSchema', () => {
    const raw = readFileSync(join(__dirname, '../../../librechat.example.yaml'), 'utf8');
    const parsed = configSchema.safeParse(yaml.load(raw));

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      return;
    }

    const groq = parsed.data.endpoints?.custom?.find((entry) => entry.name === 'groq');
    expect(groq).toBeDefined();

    const defaults = (groq?.models.default ?? []).map((entry) =>
      typeof entry === 'string' ? entry : entry.name,
    );
    const retiredGroqModels = [
      'llama3-70b-8192',
      'llama3-8b-8192',
      'llama2-70b-4096',
      'mixtral-8x7b-32768',
      'gemma-7b-it',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
    ];

    expect(defaults.length).toBeGreaterThan(0);
    for (const retired of retiredGroqModels) {
      expect(defaults).not.toContain(retired);
      expect(groq?.titleModel).not.toBe(retired);
    }
    expect(defaults).toContain(groq?.titleModel);

    const specsStart = raw.indexOf('# modelSpecs:\n');
    expect(specsStart).toBeGreaterThan(-1);
    const specsBlock = raw
      .slice(specsStart)
      .split(/\r?\n\r?\n/)[0]
      .replace(/^# ?/gm, '');
    const specsDoc = yaml.load(specsBlock);
    const parsedSpecs = specsConfigSchema.safeParse(
      specsDoc && typeof specsDoc === 'object' && 'modelSpecs' in specsDoc
        ? specsDoc.modelSpecs
        : undefined,
    );
    expect(parsedSpecs.success).toBe(true);
    if (!parsedSpecs.success) {
      return;
    }

    const groqSpecs = parsedSpecs.data.list.filter((spec) => spec.preset.endpoint === 'groq');
    expect(groqSpecs.length).toBeGreaterThan(0);
    for (const spec of groqSpecs) {
      expect(defaults).toContain(spec.preset.model);
    }
  });
});

describe('interface.logo', () => {
  it('accepts http(s) URLs and app-relative paths', () => {
    const logo = {
      url: 'https://cdn.example.com/logo.svg',
      darkUrl: '/assets/logo-dark.svg',
      iconUrl: 'assets/icon.png',
    };

    expect(interfaceSchema.parse({ logo }).logo).toEqual(logo);
  });

  it.each(['javascript:alert(1)', 'data:image/svg+xml,<svg/>', '//evil.example/logo.svg', ' '])(
    'refuses %p so it never reaches an image source',
    (url) => {
      expect(interfaceSchema.safeParse({ logo: { url } }).success).toBe(false);
    },
  );
});
