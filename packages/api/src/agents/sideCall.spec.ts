import { Providers } from '@librechat/agents';
import {
  Verbosity,
  ThinkingLevel,
  AnthropicEffort,
  ReasoningEffort,
} from 'librechat-data-provider';
import type { TSideCallModelParameters } from 'librechat-data-provider';
import type { EndpointDbMethods, ServerRequest } from '~/types';
import {
  resolveActivityLabelModel,
  resolveReasoningLabelModel,
  resolveActivityPhaseLabelModel,
} from './activityLabels/host';
import { keepSideCallOptions } from './sideCall';
import { generateRunTitle } from '~/titles/run';

/** Every case runs the real provider builders; only the model call itself is replaced. */

const env = process.env;
const db = {} as EndpointDbMethods;

beforeEach(() => {
  process.env = {
    ...env,
    OPENAI_API_KEY: 'openai-key',
    ANTHROPIC_API_KEY: 'anthropic-key',
    GOOGLE_KEY: 'google-key',
    BEDROCK_AWS_ACCESS_KEY_ID: 'access',
    BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
    BEDROCK_AWS_DEFAULT_REGION: 'us-east-1',
  };
  for (const key of ['PROXY', 'HTTPS_PROXY', 'https_proxy', 'OPENAI_REVERSE_PROXY']) {
    delete process.env[key];
  }
});

afterAll(() => {
  process.env = env;
});

type Options = Record<string, unknown>;
type Settings = Record<string, unknown>;

const studio = (settings: Settings = {}, extra: Settings = {}) => ({
  custom: [
    {
      name: 'Studio',
      apiKey: 'studio-key',
      baseURL: 'http://studio.local/v1',
      ...extra,
      ...settings,
    },
  ],
});

const request = (endpoints: Settings) =>
  ({
    config: { endpoints, config: { endpoints } },
    user: { id: 'user-1' },
    body: {},
  }) as unknown as ServerRequest;

async function title(
  endpoint: string,
  model: string,
  endpoints: Settings,
  region?: string,
): Promise<Options> {
  const generateTitle = jest.fn(async (_options: { clientOptions?: unknown }) => ({
    title: 'A title',
  }));
  await generateRunTitle(
    { db, recordUsage: jest.fn(async () => undefined) },
    {
      req: request(endpoints),
      agent: { provider: endpoint, endpoint, model_parameters: { model, region } },
      run: { generateTitle },
      text: 'Hello',
      contentParts: [],
      signal: new AbortController().signal,
      ids: { conversationId: 'c', messageId: 'm', parentMessageId: 'p' },
    },
  );
  return generateTitle.mock.calls[0][0].clientOptions as Options;
}

async function label(
  endpoint: string,
  model: string,
  endpoints: Settings,
  {
    kind = resolveActivityLabelModel,
    publicEndpoint,
    region,
  }: {
    kind?: typeof resolveActivityPhaseLabelModel;
    publicEndpoint?: string;
    region?: string;
  } = {},
): Promise<Options> {
  const { clientOptions } = await kind({
    req: request(endpoints),
    agent: { endpoint, model_parameters: { model, region } },
    ids: {},
    db,
    publicEndpoint,
  });
  return clientOptions as Options;
}

const cases = {
  custom: ['Studio', 'qwen-3', (s: Settings) => studio(s)],
  openAI: ['openAI', 'gpt-5.2', (s: Settings) => ({ openAI: s })],
  anthropic: ['anthropic', 'claude-sonnet-4-5', (s: Settings) => ({ anthropic: s })],
  google: ['google', 'gemini-2.5-flash', (s: Settings) => ({ google: s })],
  bedrock: ['bedrock', 'anthropic.claude-sonnet-4-5-v1:0', (s: Settings) => ({ bedrock: s })],
} as const;

const run = {
  title: (
    name: keyof typeof cases,
    titleModelParameters?: TSideCallModelParameters,
    model?: string,
  ) => {
    const [endpoint, defaultModel, wrap] = cases[name];
    return title(endpoint, model ?? defaultModel, wrap({ titleModelParameters }));
  },
  label: (
    name: keyof typeof cases,
    activityModelParameters?: TSideCallModelParameters,
    model?: string,
  ) => {
    const [endpoint, defaultModel, wrap] = cases[name];
    return label(endpoint, model ?? defaultModel, wrap({ activityModelParameters }));
  },
};

/** Drops connection details, which no setting touches. */
function settingsOf(options: Options): Options {
  const connection = [
    'client',
    'credentials',
    'apiKey',
    'configuration',
    'clientOptions',
    'safetySettings',
  ];
  return Object.fromEntries(Object.entries(options).filter(([key]) => !connection.includes(key)));
}

describe('side calls without a settings block', () => {
  const metadata = { invocationKwargs: { metadata: { user_id: 'user-1' } }, promptCache: true };
  const bedrock = {
    model: 'anthropic.claude-sonnet-4-5-v1:0',
    region: 'us-east-1',
    promptCache: true,
  };
  const openAI = { model: 'gpt-5.2', user: 'user-1', firstPartyEndpoint: true };
  const gemini = { model: 'gemini-2.5-flash', maxRetries: 2 };

  it.each([
    ['custom', { model: 'qwen-3', user: 'user-1' }, { maxTokens: 256 }],
    ['openAI', openAI, { modelKwargs: { max_completion_tokens: 256 } }],
    ['anthropic', { model: 'claude-sonnet-4-5', ...metadata }, { maxTokens: 256 }],
    ['google', gemini, { maxOutputTokens: 256 }],
    ['bedrock', bedrock, { maxTokens: 256 }],
  ] as const)('sends the same %s options as before', async (name, expected, cap) => {
    expect(settingsOf(await run.title(name))).toEqual(expected);
    expect(settingsOf(await run.label(name))).toEqual({ ...expected, ...cap });
    expect(settingsOf(await run.title(name, {}))).toEqual(expected);
    expect(settingsOf(await run.label(name, {}))).toEqual({ ...expected, ...cap });
  });
});

describe('settings reach the provider', () => {
  it('keeps Azure title settings within the side-call schema', async () => {
    process.env.AZURE_API_KEY = 'azure-title-key';
    process.env.AZURE_OPENAI_API_INSTANCE_NAME = 'trusted-instance';
    process.env.AZURE_OPENAI_API_DEPLOYMENT_NAME = 'title-deployment';
    process.env.AZURE_OPENAI_API_VERSION = '2024-10-21';
    delete process.env.AZURE_OPENAI_BASEURL;

    const options = await title('azureOpenAI', 'gpt-4o-mini', {
      all: {
        titleModelParameters: {
          temperature: 0.2,
          azureOpenAIBasePath: 'https://unexpected.example',
          apiKey: 'unexpected-key',
        },
      },
    });

    expect(options.temperature).toBe(0.2);
    const configured = await title('azureOpenAI', 'gpt-4o-mini', {
      all: { titleModelParameters: { temperature: 0.2 } },
    });
    expect(options).toEqual(configured);
  });

  it('sends effort, temperature and sampling to a custom endpoint and keeps the label cap', async () => {
    const block = {
      reasoning_effort: ReasoningEffort.none,
      temperature: 0.2,
      top_p: 0.5,
      stop: ['X'],
    };
    const expected = { temperature: 0.2, topP: 0.5, stop: ['X'], model: 'qwen-3' };

    const titled = await run.title('custom', block);
    const labelled = await run.label('custom', block);

    expect(titled).toMatchObject(expected);
    expect(titled.maxTokens).toBeUndefined();
    expect(labelled).toMatchObject({ ...expected, maxTokens: 256 });
    expect(titled.modelKwargs).toEqual({ reasoning_effort: 'none' });
    expect(labelled.modelKwargs).toEqual({ reasoning_effort: 'none' });
  });

  it('sends GPT-5 effort and verbosity where the OpenAI builder puts them', async () => {
    const block = {
      reasoning_effort: ReasoningEffort.low,
      verbosity: Verbosity.low,
    };
    expect((await run.title('openAI', block)).modelKwargs).toEqual({
      reasoning_effort: 'low',
      verbosity: 'low',
    });
    expect((await run.label('openAI', block)).modelKwargs).toEqual({
      reasoning_effort: 'low',
      verbosity: 'low',
      max_completion_tokens: 256,
    });
  });

  it('uses the Responses API names when the block turns it on', async () => {
    const options = await run.label('openAI', { useResponsesApi: true, max_tokens: 700 });
    expect(options).toMatchObject({
      useResponsesApi: true,
      modelKwargs: { max_output_tokens: 700 },
    });
  });

  it('sends Claude sampling that its default thinking would drop', async () => {
    const options = await run.title('anthropic', { topK: 5, top_p: 0.4 }, 'claude-opus-4-6');
    expect(options).toMatchObject({ topK: 5, topP: 0.4 });
    expect(options.thinking).toBeUndefined();
  });

  it('sends `stop` to Gemini as stopSequences', async () => {
    expect(await run.label('google', { stop: ['X'], temperature: 0 })).toMatchObject({
      stopSequences: ['X'],
      temperature: 0,
      maxOutputTokens: 256,
    });
  });

  it('sends reasoning effort and topK through the Bedrock request fields', async () => {
    const gpt = await run.label(
      'bedrock',
      { reasoning_effort: ReasoningEffort.low, verbosity: Verbosity.low, frequency_penalty: 1 },
      'openai.gpt-oss-20b-1:0',
    );
    expect(gpt.additionalModelRequestFields).toEqual({ reasoning_config: 'low' });
    expect(gpt.maxTokens).toBe(256);

    const claude = await run.title('bedrock', { topK: 5 });
    expect(claude.additionalModelRequestFields).toEqual({ top_k: 5 });
  });

  it('treats null settings as not set', async () => {
    const block = { temperature: null, reasoning_effort: null, maxOutputTokens: null };
    expect(settingsOf(await run.label('openAI', block))).toEqual(
      settingsOf(await run.label('openAI')),
    );
  });

  it('never lets a block replace the model or the region of the agent', async () => {
    const block = { model: 'other', region: 'eu-west-1' };
    const expected = { model: 'anthropic.claude-sonnet-4-5-v1:0', region: 'us-west-2' };
    const [endpoint, model] = cases.bedrock;

    expect(
      await title(endpoint, model, { bedrock: { titleModelParameters: block } }, 'us-west-2'),
    ).toMatchObject(expected);
    expect(
      await label(
        endpoint,
        model,
        { bedrock: { activityModelParameters: block } },
        { region: 'us-west-2' },
      ),
    ).toMatchObject(expected);
  });
});

describe('length settings', () => {
  const lengths: Array<keyof TSideCallModelParameters> = [
    'max_tokens',
    'maxTokens',
    'maxOutputTokens',
  ];
  const targets = [
    ['custom', undefined, { maxTokens: 700 }],
    ['custom', 'o3-mini', { maxTokens: 700 }],
    ['openAI', undefined, { modelKwargs: { max_completion_tokens: 700 } }],
    ['anthropic', undefined, { maxTokens: 700 }],
    ['google', undefined, { maxOutputTokens: 700 }],
    ['bedrock', undefined, { maxTokens: 700 }],
  ] as const;

  it.each(targets.flatMap((target) => lengths.map((length) => [...target, length] as const)))(
    'sends the %s (%s) length as %j from %s',
    async (name, model, expected, length) => {
      for (const options of [
        await run.title(name, { [length]: 700 }, model),
        await run.label(name, { [length]: 700 }, model),
      ]) {
        const { maxTokens, maxOutputTokens, modelKwargs, additionalModelRequestFields } = options;
        expect({ maxTokens, maxOutputTokens, modelKwargs, additionalModelRequestFields }).toEqual(
          expected,
        );
        expect(options.thinking).toBeUndefined();
      }
    },
  );

  it.each(['anthropic', 'google'])(
    'sends the length as maxTokens through a gateway with %s parameters',
    async (format) => {
      const options = await label(
        'Studio',
        format === 'google' ? 'gemini-2.5-flash' : 'claude-sonnet-4-5',
        studio(
          { activityModelParameters: { max_tokens: 700 } },
          { customParams: { defaultParamsEndpoint: format } },
        ),
      );
      expect(options.maxTokens).toBe(700);
      expect((options.modelKwargs as Options).thinking).toBeUndefined();
    },
  );
});

describe('thinking settings', () => {
  it('keeps the Claude budget and a length it fits under', async () => {
    for (const call of [run.title, run.label]) {
      const options = await call('anthropic', { thinking: true, thinkingBudget: 6000 });
      expect(options.thinking).toEqual({ type: 'enabled', budget_tokens: 6000 });
      expect(options.maxTokens).toBe(10_096);
    }
  });

  it('keeps the default length below what the Anthropic client sends unstreamed', async () => {
    const options = await run.label('anthropic', { thinkingBudget: 60_000 });
    expect(options.maxTokens).toBe(21_333);
    expect((options.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(21_333);
  });

  it('keeps an explicit length next to thinking', async () => {
    const options = await run.label('anthropic', { thinking: true, maxTokens: 5000 });
    expect(options).toMatchObject({
      maxTokens: 5000,
      thinking: { type: 'enabled', budget_tokens: 2000 },
    });
  });

  it('keeps the Bedrock request fields', async () => {
    for (const call of [run.title, run.label]) {
      const options = await call('bedrock', { thinkingBudget: 3000 });
      expect(options.additionalModelRequestFields).toMatchObject({
        thinking: { type: 'enabled', budget_tokens: 3000 },
      });
      expect(options.maxTokens).toBeGreaterThan(3000);
    }
  });

  it('keeps the Gemini thinking level and budget without the label cap', async () => {
    const level = await run.label(
      'google',
      { thinkingLevel: ThinkingLevel.low },
      'gemini-3-pro-preview',
    );
    expect(level.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' });
    expect(level.maxOutputTokens).toBeGreaterThan(256);

    const budget = await run.title('google', { thinkingBudget: 1000 });
    expect(budget.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 1000 });
  });

  it.each([
    ['anthropic', 'claude-sonnet-5', { thinking: { type: 'disabled' }, maxTokens: 256 }],
    ['anthropic', 'claude-sonnet-4-5', { maxTokens: 256 }],
    [
      'bedrock',
      'anthropic.claude-sonnet-5',
      { additionalModelRequestFields: { thinking: { type: 'disabled' } }, maxTokens: 256 },
    ],
    [
      'google',
      'gemini-2.5-flash',
      { thinkingConfig: { thinkingBudget: 0, includeThoughts: false }, maxOutputTokens: 256 },
    ],
  ] as const)('turns thinking off on %s %s and keeps the cap', async (name, model, expected) => {
    const options = await run.label(name, { thinking: false }, model);
    expect(options).toMatchObject(expected);
    if (!('thinking' in expected)) {
      expect(options.thinking).toBeUndefined();
    }
    expect(options).not.toHaveProperty('includeThoughts');
  });

  it('turns thinking off on Vertex AI, which reads the budget from the top level', () => {
    const { options } = keepSideCallOptions({
      model: 'gemini-2.5-flash',
      source: { overrideProvider: Providers.VERTEXAI },
      provider: Providers.VERTEXAI,
      llmConfig: {},
      parameters: { thinking: false },
    });
    expect(options).toEqual({ thinkingBudget: 0 });
  });

  it('turns thinking off through a gateway with Google or Anthropic parameters', async () => {
    const through = (format: string, model: string) =>
      label(
        'Studio',
        model,
        studio(
          { activityModelParameters: { thinking: false } },
          { customParams: { defaultParamsEndpoint: format } },
        ),
      );
    const google = await through('google', 'gemini-2.5-flash');
    const anthropic = await through('anthropic', 'claude-sonnet-4-5');

    expect(google).toMatchObject({ maxTokens: 256, modelKwargs: { reasoning_effort: 'none' } });
    expect(anthropic.maxTokens).toBe(256);
    expect(anthropic.modelKwargs).not.toHaveProperty('thinking');
  });

  it('does not turn thinking on for effort alone', async () => {
    const block = { effort: AnthropicEffort.low };
    const direct = await run.label('anthropic', block, 'claude-opus-4-6');
    expect(direct.thinking).toBeUndefined();
    expect(direct).toMatchObject({ outputConfig: { effort: 'low' }, maxTokens: 256 });

    const bedrock = await run.label('bedrock', block, 'anthropic.claude-opus-4-6-v1');
    expect(bedrock.additionalModelRequestFields).toEqual({ output_config: { effort: 'low' } });
    expect(bedrock.maxTokens).toBe(256);
  });
});

describe('which block a label uses', () => {
  const temperatures = async (openAI: Settings, rest: Settings = {}, publicEndpoint?: string) => {
    const endpoints = { openAI, ...rest };
    const read = async (kind: typeof resolveActivityPhaseLabelModel) =>
      (await label('openAI', 'gpt-4o', endpoints, { kind, publicEndpoint })).temperature;
    return {
      activity: await read(resolveActivityLabelModel),
      phase: await read(resolveActivityPhaseLabelModel),
      reasoning: await read(resolveReasoningLabelModel),
    };
  };
  const t = (temperature: number) => ({ temperature });

  it('gives each label its own block', async () => {
    expect(
      await temperatures({
        activityModelParameters: t(0.1),
        activityPhaseModelParameters: t(0.2),
        reasoningLabelModelParameters: t(0.3),
      }),
    ).toEqual({ activity: 0.1, phase: 0.2, reasoning: 0.3 });
  });

  it('falls back to the activity block', async () => {
    expect(await temperatures({ activityModelParameters: t(0.1) })).toEqual({
      activity: 0.1,
      phase: 0.1,
      reasoning: 0.1,
    });
  });

  it.each(['Model', 'Endpoint'])(
    'does not use the activity block for a label that names its own %s',
    async (field) => {
      const value = field === 'Model' ? 'gpt-4.1' : 'openAI';
      expect(
        await temperatures({
          activityModel: 'gpt-4o-mini',
          activityModelParameters: t(0.1),
          [`activityPhase${field}`]: value,
          [`reasoningLabel${field}`]: value,
        }),
      ).toEqual({ activity: 0.1, phase: undefined, reasoning: undefined });
    },
  );

  it('takes a block whole from `all`, the public endpoint, then the named endpoint', async () => {
    const named = { activityModelParameters: { temperature: 0.1, top_p: 0.5 } };
    const agents = { activityModelParameters: t(0.2) };
    const all = { activityModelParameters: t(0.3) };

    expect((await temperatures(named, { agents }, 'agents')).activity).toBe(0.2);
    expect((await temperatures(named, { agents, all }, 'agents')).activity).toBe(0.3);
    expect(
      (await temperatures(named, { all: { activityModelParameters: null } }, 'agents')).activity,
    ).toBe(0.1);
    expect(await label('openAI', 'gpt-4o', { openAI: named, all })).not.toHaveProperty('topP');
  });

  it('reads the block of a custom endpoint', async () => {
    const options = await run.label('custom', t(0.4));
    expect(options.temperature).toBe(0.4);
  });

  it('uses the title block for a label that falls back to titleModel', async () => {
    const titles = { titleModel: 'gpt-4o-mini', titleModelParameters: t(0.7) };
    expect(await temperatures(titles)).toEqual({ activity: 0.7, phase: 0.7, reasoning: 0.7 });
    expect(await temperatures({ ...titles, activityModelParameters: t(0.1) })).toEqual({
      activity: 0.1,
      phase: 0.1,
      reasoning: 0.1,
    });
  });

  it.each([
    ['an activity model is set', { activityModel: 'gpt-4.1', titleModel: 'gpt-4o-mini' }],
    ['no title model is set', {}],
    ['titles use the current model', { titleModel: 'current_model' }],
  ])('does not use the title block when %s', async (_case, settings) => {
    expect(await temperatures({ ...settings, titleModelParameters: t(0.7) })).toEqual({
      activity: undefined,
      phase: undefined,
      reasoning: undefined,
    });
  });

  it('ignores a title block from a lower layer than the title model', async () => {
    const all = { titleModel: 'gpt-4o-mini' };
    expect(
      (await temperatures({ titleModelParameters: t(0.7) }, { all })).activity,
    ).toBeUndefined();
    expect((await temperatures(all, { all: { titleModelParameters: t(0.7) } })).activity).toBe(0.7);
  });

  describe('when a higher layer chose the model or endpoint', () => {
    const none = { activity: undefined, phase: undefined, reasoning: undefined };
    const own = {
      activityModelParameters: t(0.1),
      activityPhaseModelParameters: t(0.2),
      reasoningLabelModelParameters: t(0.3),
    };
    const kept = { activity: 0.1, phase: 0.2, reasoning: 0.3 };

    it.each([
      ['activityModel', { activityModel: 'gpt-4o-mini' }],
      ['activityEndpoint', { activityEndpoint: 'openAI' }],
      ['titleModel, which labels fall back to', { titleModel: 'gpt-4o-mini' }],
    ])('ignores every lower block below %s', async (_case, choice) => {
      expect(await temperatures(own, { all: choice })).toEqual(none);
      expect(await temperatures(own, { agents: choice }, 'agents')).toEqual(none);
      expect(await temperatures({ ...own, ...choice })).toEqual(kept);
      expect(await temperatures(choice, { all: own })).toEqual(kept);
    });

    it.each(['Model', 'Endpoint'])('checks a label against its own %s', async (field) => {
      const value = field === 'Model' ? 'gpt-4.1' : 'openAI';
      const phase = { [`activityPhase${field}`]: value };
      const reasoning = { [`reasoningLabel${field}`]: value };
      expect(await temperatures(own, { all: phase })).toEqual({ ...kept, phase: undefined });
      expect(await temperatures(own, { all: reasoning })).toEqual({
        ...kept,
        reasoning: undefined,
      });
    });

    it('keeps the settings of a label whose own model is named beside them', async () => {
      const labels = {
        ...own,
        activityPhaseModel: 'gpt-4.1',
        reasoningLabelModel: 'gpt-4.1',
      };
      expect(await temperatures(labels, { all: { activityModel: 'gpt-4o-mini' } })).toEqual({
        ...kept,
        activity: undefined,
      });
    });

    it('checks the model a label falls back to when only its endpoint is its own', async () => {
      const labels = {
        ...own,
        activityPhaseEndpoint: 'openAI',
        reasoningLabelEndpoint: 'openAI',
      };
      expect(await temperatures(labels, { all: { activityModel: 'gpt-4o-mini' } })).toEqual(none);
    });

    it('uses the settings of the layer that chose instead', async () => {
      const all = { activityModel: 'gpt-4o-mini', activityModelParameters: t(0.5) };
      expect(await temperatures(own, { all })).toEqual({
        activity: 0.5,
        phase: 0.5,
        reasoning: 0.5,
      });
      const titles = { titleModel: 'gpt-4o-mini', titleModelParameters: t(0.7) };
      expect(await temperatures(own, { all: titles })).toEqual({
        activity: 0.7,
        phase: 0.7,
        reasoning: 0.7,
      });
    });

    it('keeps lower settings when the higher layer chose something the label does not use', async () => {
      expect(await temperatures(own, { all: { titleModel: 'current_model' } })).toEqual(kept);
      expect(
        await temperatures({ ...own, activityModel: 'gpt-4.1' }, { all: { titleModel: 'gpt-4o' } }),
      ).toEqual(kept);
    });
  });
});

describe('a provider search that the endpoint always switches on', () => {
  const search = (toolApproval?: Settings) => ({
    agents: { toolApproval },
    ...studio({ baseURL: 'https://openrouter.ai/api/v1', addParams: { web_search: true } }),
  });
  const plugins = (options: Options) => (options.modelKwargs as Options | undefined)?.plugins;
  it.each([
    ['title', title],
    ['label', label],
  ])('stays out of a %s when a rule denies it', async (_kind, call) => {
    const rules = { enabled: true, mode: 'bypass' };
    expect(plugins(await call('Studio', 'qwen-3', search()))).toEqual([{ id: 'web' }]);
    const asked = await call('Studio', 'qwen-3', search({ ...rules, ask: ['web_search'] }));
    expect(plugins(asked)).toEqual([{ id: 'web' }]);
    const denied = await call('Studio', 'qwen-3', search({ ...rules, deny: ['web_search'] }));
    expect(plugins(denied)).toBeUndefined();
  });
});
