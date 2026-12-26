import { EModelEndpoint } from 'librechat-data-provider';
import type { EndpointTokenConfig } from '~/types';
import {
  matchModelName,
  getModelMaxTokens,
  getReportedContext,
  getModelTokenValue,
  maxTokensMap,
  findMatchingPattern,
  processReportedContexts,
} from './tokens';

it('resolves the full Gemini Helium context window', () => {
  expect(getModelMaxTokens('gemini-helium', EModelEndpoint.google)).toBe(1_048_576);
});

it('matches prefixed Helium ahead of generic Gemini without changing neighboring models', () => {
  expect(matchModelName('models/gemini-helium-preview', EModelEndpoint.google)).toBe(
    'gemini-helium',
  );
  expect(matchModelName('models/gemini-4-neon', EModelEndpoint.google)).toBe('gemini-4-neon');
  expect(matchModelName('gemini-pro', EModelEndpoint.google)).toBe('gemini');
});

describe('Bedrock OpenAI context windows', () => {
  const models = [
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-6-astra',
    'gpt-6.2-astra',
    'gpt-6.3-astra',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ];

  it.each(models)('resolves %s across Bedrock inference profiles', (model) => {
    for (const prefix of ['', 'us.', 'global.']) {
      expect(getModelMaxTokens(`${prefix}openai.${model}`, EModelEndpoint.bedrock)).toBe(950000);
    }
  });

  it('matches versioned profiles without changing the native OpenAI context window', () => {
    expect(getModelMaxTokens('us.openai.gpt-6-sol-2026-09-22', EModelEndpoint.bedrock)).toBe(
      950000,
    );
    expect(getModelMaxTokens('gpt-6-sol', EModelEndpoint.openAI)).toBe(1050000);
  });

  it('keeps GPT-OSS limits and unknown-model fallback unchanged', () => {
    for (const model of ['openai.gpt-oss-20b-1:0', 'us.openai.gpt-oss-120b-1:0']) {
      expect(getModelMaxTokens(model, EModelEndpoint.bedrock)).toBe(128000);
    }
    expect(getModelMaxTokens('us.openai.unknown-model', EModelEndpoint.bedrock)).toBeUndefined();
  });

  it('preserves explicit endpoint overrides while falling back for unlisted profiles', () => {
    const override: EndpointTokenConfig = {
      'openai.gpt-6-sol': { context: 64000, prompt: 1, completion: 1 },
    };
    expect(getModelMaxTokens('us.openai.gpt-6-sol', EModelEndpoint.bedrock, override)).toBe(64000);
    expect(getModelMaxTokens('global.openai.gpt-6-luna', EModelEndpoint.bedrock, override)).toBe(
      950000,
    );
  });

  it('prefers the GPT-5.6 key over shorter keys proposed for Bedrock Mantle', () => {
    const keys = {
      'openai.gpt-5': 272000,
      'openai.gpt-5.5': 272000,
      'openai.gpt-5.6': 950000,
    };
    expect(findMatchingPattern('us.openai.gpt-5.6-sol', keys)).toBe('openai.gpt-5.6');
  });
});

describe('Bedrock NVIDIA Nemotron context windows', () => {
  it.each([
    ['nvidia.nemotron-super-3-120b', 256000],
    ['nvidia.nemotron-nano-3-30b', 256000],
    ['nvidia.nemotron-nano-9b-v2', 128000],
    ['nvidia.nemotron-nano-12b-v2', 128000],
  ])('resolves %s to its Bedrock context window', (model, context) => {
    for (const prefix of ['', 'us.', 'global.']) {
      expect(getModelMaxTokens(`${prefix}${model}`, EModelEndpoint.bedrock)).toBe(context);
    }
  });

  it('keeps unknown NVIDIA models on the fallback and honors endpoint overrides', () => {
    expect(getModelMaxTokens('nvidia.unknown-model', EModelEndpoint.bedrock)).toBeUndefined();
    const override: EndpointTokenConfig = {
      'nvidia.nemotron-super-3-120b': { context: 64000, prompt: 1, completion: 1 },
    };
    expect(
      getModelMaxTokens('nvidia.nemotron-super-3-120b', EModelEndpoint.bedrock, override),
    ).toBe(64000);
  });
});

describe('Bedrock vendor-prefixed context windows', () => {
  it.each([
    ['ai21.jamba-1-5-large-v1:0', 256000],
    ['ai21.jamba-1-5-mini-v1:0', 256000],
    ['anthropic.claude-mythos-preview', 1000000],
    ['google.gemma-3-4b-it', 128000],
    ['google.gemma-3-12b-it', 128000],
    ['google.gemma-3-27b-it', 128000],
    ['minimax.minimax-m2', 1000000],
    ['minimax.minimax-m2.1', 196000],
    ['minimax.minimax-m2.5', 196000],
    ['mistral.devstral-2-123b', 256000],
    ['mistral.magistral-small-2509', 128000],
    ['mistral.ministral-3-3b-instruct', 128000],
    ['mistral.ministral-3-8b-instruct', 128000],
    ['mistral.ministral-3-14b-instruct', 128000],
    ['mistral.voxtral-mini-3b-2507', 32768],
    ['mistral.voxtral-small-24b-2507', 32768],
    ['openai.gpt-5.4', 950000],
    ['openai.gpt-5.5', 950000],
    ['openai.gpt-6.1-terra', 950000],
    ['openai.gpt-oss-safeguard-20b', 128000],
    ['openai.gpt-oss-safeguard-120b', 128000],
    ['qwen.qwen3-32b-v1:0', 32768],
    ['qwen.qwen3-235b-a22b-2507-v1:0', 262144],
    ['qwen.qwen3-coder-30b-a3b-v1:0', 262144],
    ['qwen.qwen3-coder-480b-a35b-v1:0', 262144],
    ['qwen.qwen3-coder-next', 262144],
    ['qwen.qwen3-next-80b-a3b', 256000],
    ['qwen.qwen3-vl-235b-a22b', 256000],
    ['writer.palmyra-vision-7b', 4096],
    ['writer.palmyra-x4-v1:0', 128000],
    ['writer.palmyra-x5-v1:0', 128000],
    ['xai.grok-4.6', 500000],
    ['xai.grok-4.7', 524288],
    ['zai.glm-4.7', 203000],
    ['zai.glm-4.7-flash', 203000],
    ['zai.glm-5', 200000],
    ['zai.glm-5.3', 1000000],
  ])('resolves %s to its Bedrock context window', (model, context) => {
    for (const prefix of ['', 'us.', 'global.']) {
      expect(getModelMaxTokens(`${prefix}${model}`, EModelEndpoint.bedrock)).toBe(context);
    }
  });
});

describe('getModelMaxTokens partial-override fallback', () => {
  const partialOverride: EndpointTokenConfig = {
    'custom-model': { prompt: 1, completion: 2, context: 32000, output: 4096 },
  };

  it('returns undefined for non-string model values from JavaScript consumers', () => {
    for (const model of [undefined, null, 123]) {
      expect(getModelMaxTokens(model as unknown as string)).toBeUndefined();
    }
  });

  it('uses the override for a listed model', () => {
    expect(getModelMaxTokens('custom-model', EModelEndpoint.openAI, partialOverride)).toBe(32000);
  });

  it('falls back to the built-in map for a model absent from a partial override', () => {
    const fallback = getModelMaxTokens('gpt-4o', EModelEndpoint.openAI, partialOverride);
    const builtin = getModelMaxTokens('gpt-4o', EModelEndpoint.openAI);
    expect(fallback).toBe(builtin);
    expect(fallback).toBeGreaterThan(100000);
  });
});

describe('future Claude context windows', () => {
  it('uses the 1M profile for future Sonnet and Opus model IDs', () => {
    for (const model of ['claude-sonnet-6', 'claude-opus-6']) {
      expect(getModelMaxTokens(model, EModelEndpoint.anthropic)).toBe(1000000);
    }
  });

  it('keeps the safe Claude fallback for unsupported model families', () => {
    expect(getModelMaxTokens('claude-haiku-4', EModelEndpoint.anthropic)).toBe(100000);
  });
});

describe('gpt-5.6 tiers', () => {
  it('resolves 1.05M context for every tier and the sol alias', () => {
    for (const model of ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1050000);
    }
  });

  it('matches the longest tier key over the shorter gpt-5 pattern', () => {
    expect(getModelMaxTokens('openai/gpt-5.6-terra-2026-07-09', EModelEndpoint.openAI)).toBe(
      1050000,
    );
    expect(getModelMaxTokens('gpt-5', EModelEndpoint.openAI)).toBe(400000);
  });
});

describe('Gemini 3.7 Flash', () => {
  it('resolves the 1,048,576-token context window', () => {
    expect(getModelMaxTokens('gemini-3.7-flash', EModelEndpoint.google)).toBe(1048576);
  });

  it('matches the longest key over the shorter gemini-3 pattern for aliases', () => {
    expect(getModelMaxTokens('models/gemini-3.7-flash-latest', EModelEndpoint.google)).toBe(
      1048576,
    );
    expect(getModelMaxTokens('gemini-3', EModelEndpoint.google)).toBe(1000000);
  });
});

describe('Gemini 3.8 Flash', () => {
  it('resolves the 1,048,576-token context window', () => {
    expect(getModelMaxTokens('gemini-3.8-flash', EModelEndpoint.google)).toBe(1048576);
  });

  it('matches the longest key over the shorter gemini-3 pattern for aliases', () => {
    expect(getModelMaxTokens('models/gemini-3.8-flash-latest', EModelEndpoint.google)).toBe(
      1048576,
    );
  });
});

describe('GPT point releases', () => {
  it('inherit their family context window', () => {
    for (const model of ['gpt-6.1-sol', 'gpt-6.1-sol-2026-10-01', 'openai/gpt-6.1-sol']) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1050000);
    }
    expect(getModelMaxTokens('gpt-6.2-astra', EModelEndpoint.openAI)).toBe(1050000);
    expect(getModelMaxTokens('us.openai.gpt-6.1-sol', EModelEndpoint.bedrock)).toBe(950000);
  });

  it('prefer an explicit entry for the release over its family', () => {
    const override: EndpointTokenConfig = {
      'gpt-6.1-sol': { context: 400000, prompt: 1, completion: 1 },
    };
    expect(getModelMaxTokens('gpt-6.1-sol', EModelEndpoint.openAI, override)).toBe(400000);
    expect(findMatchingPattern('gpt-6.1-sol', { 'gpt-6-sol': 1, 'gpt-6.1-sol': 2 })).toBe(
      'gpt-6.1-sol',
    );
  });

  it('leave unknown families unresolved', () => {
    expect(getModelMaxTokens('gpt-7.1-sol', EModelEndpoint.openAI)).toBeUndefined();
    expect(findMatchingPattern('gpt-6.1-nova', { 'gpt-6-sol': 1 })).toBeNull();
  });
});

describe('GPT vendor variants', () => {
  it.each([
    ['gpt-daybreak-blue-6-sol', 'gpt-6-sol'],
    ['gpt-daybreak-blue-6-luna', 'gpt-6-luna'],
    ['gpt-daybreak-blue-5.6-sol', 'gpt-5.6'],
    ['gpt-daybreak-blue-6.2-sol', 'gpt-6-sol'],
    ['gpt-daybreak-blue-6.1-terra', 'gpt-6.1-terra'],
  ])('resolve %s through its base release to %s', (model, key) => {
    expect(matchModelName(model, EModelEndpoint.custom)).toBe(key);
    expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(1050000);
    expect(getModelMaxTokens(model, EModelEndpoint.agents)).toBe(1050000);
  });

  it('resolve vendor-prefixed and snapshot ids', () => {
    for (const model of [
      'openai/gpt-daybreak-blue-6-sol',
      'daybreak/gpt-daybreak-blue-6-sol',
      'gpt-daybreak-blue-6-sol-2026-11-01',
    ]) {
      expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(1050000);
    }
    expect(getModelMaxTokens('us.openai.gpt-daybreak-blue-6-sol', EModelEndpoint.bedrock)).toBe(
      950000,
    );
  });

  it('prefer an explicit entry for the variant over its base release', () => {
    expect(findMatchingPattern('gpt-daybreak-blue-6-sol', { 'gpt-6-sol': 1 })).toBe('gpt-6-sol');
    expect(
      findMatchingPattern('gpt-daybreak-blue-6-sol', {
        'gpt-6-sol': 1,
        'gpt-daybreak-blue-6-sol': 2,
      }),
    ).toBe('gpt-daybreak-blue-6-sol');
    const override: EndpointTokenConfig = {
      'gpt-daybreak-blue-6-sol': { context: 64000, prompt: 1, completion: 1 },
    };
    expect(getModelMaxTokens('gpt-daybreak-blue-6-sol', EModelEndpoint.custom, override)).toBe(
      64000,
    );
  });

  it('use the base release from an endpoint token config and leave unknown ids on its default', () => {
    const config: Record<string, number> = { system_default: 8000, 'gpt-6-sol': 900000 };
    expect(getModelTokenValue('gpt-daybreak-blue-6-sol', config)).toBe(900000);
    for (const model of ['daybreak-blue-6-sol', 'gpt-daybreak-blue-7-sol', 'chatgpt-blue-6-sol']) {
      expect(getModelTokenValue(model, config)).toBe(8000);
    }
    expect(getModelMaxTokens('gpt-daybreak-blue-7-sol', EModelEndpoint.custom)).toBeUndefined();
  });
});

describe('GPT-6 Astra', () => {
  it('resolves 1.05M context', () => {
    expect(getModelMaxTokens('gpt-6-astra', EModelEndpoint.openAI)).toBe(1050000);
  });

  it('matches its own key for snapshots and provider prefixes', () => {
    for (const model of [
      'gpt-6-astra-2026-04-30',
      'openai/gpt-6-astra',
      'gpt-6-astra-2026-04-30/openai',
    ]) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1050000);
    }
  });
});

describe('Gemini 4 Argon', () => {
  it('resolves the shared 1,048,576-token context window', () => {
    expect(getModelMaxTokens('gemini-4-argon', EModelEndpoint.google)).toBe(1048576);
  });

  it('matches the Argon key for prefixed and variant ids', () => {
    expect(getModelMaxTokens('models/gemini-4-argon', EModelEndpoint.google)).toBe(1048576);
    expect(getModelMaxTokens('gemini-4-argon-cyber-permissive', EModelEndpoint.google)).toBe(
      1048576,
    );
  });
});

describe('Qwen3.5 and later generations', () => {
  it('resolves 262K for the vLLM model id that regressed to the qwen3 window', () => {
    expect(getModelMaxTokens('Qwen/Qwen3.5-397B-A17B-FP8', EModelEndpoint.openAI)).toBe(262144);
  });

  it('resolves 262K natively for every 3.5 through 3.8 generation', () => {
    for (const model of ['qwen3.5', 'qwen3.6', 'qwen3.7', 'qwen3.8']) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(262144);
      expect(getModelMaxTokens(`Qwen/${model}-27B`, EModelEndpoint.openAI)).toBe(262144);
    }
  });

  it('prefers the hosted plus/flash tiers over the generation window', () => {
    for (const model of ['qwen3.5-plus', 'qwen3.6-flash', 'qwen3.7-plus']) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1000000);
    }
  });

  it('leaves the qwen3 generation and its parameter sizes untouched', () => {
    expect(getModelMaxTokens('qwen3', EModelEndpoint.openAI)).toBe(40960);
    expect(getModelMaxTokens('qwen3-30b-a3b', EModelEndpoint.openAI)).toBe(40960);
    expect(getModelMaxTokens('qwen3-235b-a22b', EModelEndpoint.openAI)).toBe(40960);
    expect(getModelMaxTokens('qwen2.5-72b', EModelEndpoint.openAI)).toBe(32000);
  });
});

/** Each window is the maker's published one; the PR that added a row links its page. */
describe('current open models', () => {
  it.each([
    ['deepseek/deepseek-v4.1-flash-1214', 1048576],
    ['deepseek-v4.1-flash:1214-cloud', 1048576],
    ['moonshotai/kimi-k3.1-pro', 1048576],
    ['kimi-k3.1-pro-highspeed', 1048576],
    ['kimi-k3.2-flash', 1048576],
    ['moonshotai/kimi-k2.7-code', 262144],
    ['z-ai/glm-5.4', 1048576],
    ['zai-org/GLM-5.4', 1048576],
    ['z-ai/glm-5.3-flashx-legal', 1048576],
    ['z-ai/glm-4.6v', 128000],
    ['minimax/minimax-m4', 1000000],
    ['MiniMax-M4-Highspeed', 1000000],
    ['minimax/minimax-m3.1-flash', 1048576],
    ['qwen/qwen4-max', 1000000],
    ['Qwen/Qwen4-35B-A3B', 1048576],
    ['qwen4:35b-a3b-q4_K_M', 1048576],
    ['qwen4', 1000000],
    ['qwen/qwen3.8-max-0902', 1000000],
    ['qwen/qwen3.7-max', 1000000],
    ['Qwen/Qwen3.8-27B', 262144],
    ['meta/muse-wonder', 1048576],
    ['meta/muse-ember-1.1', 1048576],
    ['meta/muse-spark-open', 1048576],
    ['meta-models/Muse-Glimmer-1.5-30B', 1048576],
    ['muse-glimmer:30b', 131072],
    ['mistralai/mistral-large-4-0', 1000000],
    ['mistral-large-latest', 1000000],
    ['mistralai/mistral-small-2603', 256000],
    ['mistral-small-latest', 256000],
    ['google/gemma-4-12B-it', 256000],
    ['gemma4:12b-it-qat', 256000],
  ])('resolves %s to its published window', (model, context) => {
    expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(context);
  });

  it.each([
    ['mistral-small-2402', 31990],
    ['mistralai/mistral-small-24b-instruct-2501', 31990],
    ['mistral-large-2407', 127500],
    ['mistral-large-2411', 131000],
    ['mistralai/mistral-large-2512', 255000],
    ['qwen/qwen3.8-2.4t-a95b', 262144],
    ['qwen3:4b', 40960],
    ['z-ai/glm-4.6', 200000],
    ['z-ai/glm-5', 204800],
    ['z-ai/glm-5.1', 204800],
    ['google/gemma-4-E4B-it', 128000],
    ['minimax/minimax-m2.7', 204800],
    ['moonshotai/kimi-k2', 262144],
  ])('keeps %s on its own window', (model, context) => {
    expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(context);
  });
});

describe('Meta Muse and Llama 4', () => {
  /** https://dev.meta.ai/docs/models */
  it('resolves the 1M Muse Spark window across id spellings', () => {
    for (const model of ['muse-spark-1.1', 'meta/muse-spark-1.2', 'muse-spark-1.3', 'musespark']) {
      expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1048576);
    }
  });

  it('resolves the 131K Muse Glimmer window', () => {
    expect(getModelMaxTokens('meta-models/Muse-Glimmer-30B', EModelEndpoint.openAI)).toBe(131072);
  });

  it('resolves Llama 4 instead of falling through to no match', () => {
    for (const model of [
      'meta.llama4-scout-17b-instruct-v1:0',
      'meta-llama/Llama-4-Maverick-17B-128E-Instruct',
    ]) {
      expect(getModelMaxTokens(model, EModelEndpoint.bedrock)).toBe(1048576);
    }
  });

  it('keeps Llama 3.x on its own window', () => {
    expect(getModelMaxTokens('llama-3.3-70b', EModelEndpoint.openAI)).toBe(127500);
  });
});

describe('newer windows for existing families', () => {
  it.each([
    ['grok-4.6', 500000],
    ['x-ai/grok-4-5', 500000],
    ['deepseek-v3.2', 163840],
    ['deepseek-flash', 1048576],
    ['deepseek-v4-flash', 1048576],
    ['glm-4.7', 204800],
    ['z-ai/glm-5.2', 1048576],
    ['glm-5.3', 1048576],
    ['moonshotai/kimi-k3', 1048576],
    ['kimi-k2.7-code', 262144],
    ['minimax-m3', 1048576],
    ['mistral-medium-3-5', 262144],
    ['mistral-5-flash', 1000000],
    ['mistral-5-0-nano', 1000000],
    ['mistralai/mistral-5-nano', 1000000],
    ['nova-2-lite', 995000],
  ])('resolves %s to %i tokens', (model, expected) => {
    expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(expected);
  });

  it('keeps command-a-plus off the wider command-a window', () => {
    expect(getModelMaxTokens('command-a', EModelEndpoint.openAI)).toBe(255500);
    expect(getModelMaxTokens('command-a-plus-05-2026', EModelEndpoint.openAI)).toBe(127500);
  });
});

describe('vendor-prefixed model ids', () => {
  it('matches the model segment rather than the vendor prefix', () => {
    expect(getModelMaxTokens('moonshotai/kimi-k2', EModelEndpoint.openAI)).toBe(262144);
    expect(getModelMaxTokens('moonshot/kimi-k2', EModelEndpoint.openAI)).toBe(262144);
    expect(getModelMaxTokens('moonshotai/kimi-k3', EModelEndpoint.openAI)).toBe(1048576);
  });

  it('still resolves prefixed ids whose model segment alone has no match', () => {
    expect(getModelMaxTokens('moonshot/v1-8k', EModelEndpoint.openAI)).toBe(
      getModelMaxTokens('moonshot', EModelEndpoint.openAI),
    );
  });

  it('keeps a vendor-keyed override entry over a bare one', () => {
    const config: EndpointTokenConfig = {
      'openrouter/foo': { prompt: 1, completion: 2, context: 900000, output: 1 },
      foo: { prompt: 1, completion: 2, context: 1000, output: 1 },
    };
    expect(getModelMaxTokens('openrouter/foo', EModelEndpoint.custom, config)).toBe(900000);
    expect(getModelMaxTokens('openrouter/foo-latest', EModelEndpoint.custom, config)).toBe(900000);
    expect(getModelMaxTokens('other/foo-latest', EModelEndpoint.custom, config)).toBe(1000);
  });

  it('leaves dot-separated bedrock ids alone', () => {
    expect(getModelMaxTokens('moonshot.kimi-k2-thinking', EModelEndpoint.bedrock)).toBe(262144);
    expect(getModelMaxTokens('us.anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe(200000);
  });
});

describe('Grok 4.20 context window', () => {
  it('resolves dated grok-4.20 models to the 1M window instead of Grok 4', () => {
    expect(getModelMaxTokens('grok-4.20-0309-non-reasoning', EModelEndpoint.custom)).toBe(1000000);
  });
});

describe('Grok 4.7 context window', () => {
  it.each(['grok-4.7', 'x-ai/grok-4.7', 'xai/grok-4.7', 'grok-4-7'])(
    'resolves %s through the custom endpoint without falling back to Grok 4',
    (model) => {
      expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(500000);
    },
  );

  it('preserves explicit operator context overrides', () => {
    const config: EndpointTokenConfig = {
      'grok-4.7': { prompt: 2, completion: 6, context: 32000, output: 4096 },
    };
    expect(getModelMaxTokens('grok-4.7', EModelEndpoint.custom, config)).toBe(32000);
  });

  it('keeps older Grok context windows unchanged', () => {
    expect(getModelMaxTokens('grok-4', EModelEndpoint.custom)).toBe(256000);
    expect(getModelMaxTokens('grok-4-fast', EModelEndpoint.custom)).toBe(2000000);
    expect(getModelMaxTokens('grok-4.6', EModelEndpoint.custom)).toBe(500000);
  });
});

describe('Opus 5.5 token limits', () => {
  it.each([
    'claude-opus-5-5',
    'claude-opus-5.5',
    'anthropic/claude-opus-5-5',
    'global.anthropic.claude-opus-5-5',
  ])('resolves %s to the existing modern Claude profile', (model) => {
    expect(getModelMaxTokens(model)).toBe(1000000);
  });
});

/** https://platform.claude.com/docs/en/about-claude/models/overview */
describe.each(['opus', 'sonnet'])('Claude %s 5.6 token limits', (family) => {
  it.each([
    [`claude-${family}-5-6`, `claude-${family}-5-6`],
    [`claude-${family}-5.6`, `claude-${family}-5.6`],
    [`anthropic/claude-${family}-5.6`, `claude-${family}-5.6`],
    [`global.anthropic.claude-${family}-5-6`, `claude-${family}-5-6`],
    [`us.anthropic.claude-${family}-5-6`, `claude-${family}-5-6`],
  ])('resolves %s through its own key', (model, key) => {
    for (const endpoint of [
      EModelEndpoint.anthropic,
      EModelEndpoint.bedrock,
      EModelEndpoint.custom,
    ]) {
      expect(getModelMaxTokens(model, endpoint)).toBe(1000000);
      expect(findMatchingPattern(model, maxTokensMap[endpoint])).toBe(key);
    }
  });

  it('leaves earlier releases on their own keys', () => {
    for (const release of [`claude-${family}-5`, `claude-${family}-5-5`]) {
      expect(findMatchingPattern(release, maxTokensMap[EModelEndpoint.anthropic])).toBe(release);
    }
  });
});

describe('Haiku 5.5 token limits', () => {
  it.each([
    'claude-haiku-5-5',
    'claude-haiku-5.5',
    'anthropic/claude-haiku-5-5',
    'global.anthropic.claude-haiku-5-5',
  ])('resolves %s to the modern Claude profile', (model) => {
    expect(getModelMaxTokens(model)).toBe(1000000);
    expect(getModelMaxTokens(model, EModelEndpoint.anthropic)).toBe(1000000);
  });

  it('keeps Haiku 4.5 at a 200K context', () => {
    expect(getModelMaxTokens('claude-haiku-4-5', EModelEndpoint.anthropic)).toBe(200000);
  });
});

describe('Sonnet 5.5 token limits', () => {
  it.each([
    'claude-sonnet-5-5',
    'claude-sonnet-5.5',
    'anthropic/claude-sonnet-5-5',
    'global.anthropic.claude-sonnet-5-5',
  ])('resolves %s to the modern Claude profile', (model) => {
    expect(getModelMaxTokens(model)).toBe(1000000);
    expect(getModelMaxTokens(model, EModelEndpoint.anthropic)).toBe(1000000);
  });
});

describe.each([
  'gpt-6-sol',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-6.2-astra',
  'gpt-6.3-astra',
])('%s token limits', (model) => {
  it('resolves exact, snapshot, and provider-prefixed IDs', () => {
    for (const name of [model, `${model}-2026-09-22`, `openai/${model}`]) {
      expect(getModelMaxTokens(name, EModelEndpoint.openAI)).toBe(1050000);
    }
  });
});

describe('Terra context overrides', () => {
  const model = 'gpt-6.1-terra';
  it('honors explicit overrides and falls back for unlisted native models', () => {
    expect(
      getModelMaxTokens(model, EModelEndpoint.openAI, {
        [model]: { context: 64000, prompt: 1, completion: 5 },
      }),
    ).toBe(64000);
    expect(
      getModelMaxTokens(model, EModelEndpoint.openAI, {
        'gpt-4.1': { context: 64000, prompt: 1, completion: 1 },
      }),
    ).toBe(1050000);
  });
  it('keeps the separate Bedrock context window', () => {
    expect(getModelMaxTokens(`us.openai.${model}`, EModelEndpoint.bedrock)).toBe(950000);
  });
});

describe('Claude Fable 5.2 context window', () => {
  it.each(['claude-fable-5-2', 'anthropic/claude-fable-5-2'])(
    'resolves the 1M context window for %s',
    (model) => {
      expect(getModelMaxTokens(model, EModelEndpoint.anthropic)).toBe(1000000);
      expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(1000000);
    },
  );
});

describe('Claude version boundaries', () => {
  const rates = { 'claude-fable-5': 10, 'claude-fable-5-1': 10, 'claude-fable-5-2': 8 };

  it.each([
    'claude-fable-5-20260609',
    'anthropic/claude-fable-5-20260609',
    'anthropic.claude-fable-5-20260609',
  ])('does not mistake the date in %s for a minor version', (model) => {
    expect(findMatchingPattern(model, rates)).toBe('claude-fable-5');
  });

  it.each(['claude-fable-5-2', 'claude-fable-5-2-20261109'])(
    'still resolves a complete minor version in %s',
    (model) => {
      expect(findMatchingPattern(model, rates)).toBe('claude-fable-5-2');
    },
  );
});

describe('Claude Mythos 5.2 context window', () => {
  it.each(['claude-mythos-5-2', 'anthropic/claude-mythos-5-2'])(
    'resolves the 1M context window for %s',
    (model) => {
      expect(getModelMaxTokens(model, EModelEndpoint.anthropic)).toBe(1000000);
      expect(getModelMaxTokens(model, EModelEndpoint.custom)).toBe(1000000);
    },
  );
});

describe('Claude Mythos version boundaries', () => {
  const rates = { 'claude-mythos-5': 10, 'claude-mythos-5-1': 10, 'claude-mythos-5-2': 8 };

  it.each([
    'claude-mythos-5-20260609',
    'anthropic/claude-mythos-5-20260609',
    'anthropic.claude-mythos-5-20260609',
  ])('does not mistake the date in %s for a minor version', (model) => {
    expect(findMatchingPattern(model, rates)).toBe('claude-mythos-5');
  });

  it.each(['claude-mythos-5-2', 'claude-mythos-5-2-20261109'])(
    'still resolves a complete minor version in %s',
    (model) => {
      expect(findMatchingPattern(model, rates)).toBe('claude-mythos-5-2');
    },
  );
});
describe('GPT-6 Cyber', () => {
  it.each(['gpt-6-cyber', 'gpt-6.2-cyber'])('resolves the published window of %s', (model) => {
    expect(getModelMaxTokens(model, EModelEndpoint.openAI)).toBe(1050000);
    expect(findMatchingPattern(model, maxTokensMap[EModelEndpoint.openAI])).toBe(model);
  });

  /** https://developers.openai.com/api/docs/models/gpt-5.6-cyber */
  it('resolves the smaller GPT-5.6 Cyber context window', () => {
    expect(getModelMaxTokens('gpt-5.6-cyber', EModelEndpoint.openAI)).toBe(400000);
    expect(getModelMaxTokens('gpt-5.6-sol', EModelEndpoint.openAI)).toBe(1050000);
  });
});

describe('GPT-6 and Gemini 4 context defaults', () => {
  it.each([
    ['gemini-4-carbon', EModelEndpoint.google, 1048576],
    ['gemini-4-neon', EModelEndpoint.google, 1048576],
    ['models/gemini-4-carbon', EModelEndpoint.google, 1048576],
    ['gemini-4-carbon-cyber-permissive', EModelEndpoint.google, 1048576],
    ['gemini-4-neon-2026-11-01', EModelEndpoint.google, 1048576],
    ['google/gemini-4-neon', EModelEndpoint.custom, 1048576],
    ['gemini-4', EModelEndpoint.agents, 1048576],
    ['gemini-4-new-variant', EModelEndpoint.google, 1048576],
    ['gpt-6', EModelEndpoint.openAI, 1050000],
    ['openai/gpt-6-new-variant', EModelEndpoint.custom, 1050000],
    ['gpt-6.2-new-variant', EModelEndpoint.azureOpenAI, 1050000],
  ])('resolves %s on %s to %i tokens', (model, endpoint, expected) => {
    expect(getModelMaxTokens(model, endpoint)).toBe(expected);
  });

  it('preserves configured context limits and falls back for unlisted models', () => {
    const overrides: EndpointTokenConfig = {
      'gemini-4-carbon': { context: 64000, prompt: 1, completion: 1 },
      'gpt-6': { context: 128000, prompt: 1, completion: 1 },
    };
    expect(getModelMaxTokens('models/gemini-4-carbon', EModelEndpoint.google, overrides)).toBe(
      64000,
    );
    expect(getModelMaxTokens('gpt-6-sol', EModelEndpoint.openAI, overrides)).toBe(128000);
    expect(getModelMaxTokens('gemini-4-neon', EModelEndpoint.google, overrides)).toBe(1048576);
  });

  it('keeps specific keys and unrelated generations distinct', () => {
    expect(getModelMaxTokens('gpt-60-sol', EModelEndpoint.openAI)).toBeUndefined();
    expect(getModelMaxTokens('gpt-6', EModelEndpoint.bedrock)).toBeUndefined();
    expect(getModelMaxTokens('gpt-6', EModelEndpoint.google)).toBeUndefined();
    expect(matchModelName('gpt-6.1-sol', EModelEndpoint.openAI)).toBe('gpt-6-sol');
    expect(getModelMaxTokens('gemini-40-neon', EModelEndpoint.google)).toBe(30720);
    expect(getModelMaxTokens('gemini-3', EModelEndpoint.google)).toBe(1000000);
    expect(
      findMatchingPattern('gemini-4-neon', { 'gemini-4': 1048576, 'gemini-4-neon': 64000 }),
    ).toBe('gemini-4-neon');
  });
});

describe('provider-reported context windows', () => {
  /** Trimmed from a llama.cpp router's `GET /v1/models` (build b12359) */
  const router = {
    object: 'list',
    data: [
      {
        id: 'Qwen4-35B-A3B-Q5_K_S',
        object: 'model',
        owned_by: 'llamacpp',
        context_length: 1048576,
        meta: { n_ctx: 262144, n_ctx_train: 1048576, n_vocab: 248320 },
        status: { value: 'loaded', args: ['/usr/bin/llama-server', '--ctx-size', '262144'] },
      },
      {
        id: 'Qwen3.8-27B-Q6_K',
        object: 'model',
        owned_by: 'llamacpp',
        context_length: 262144,
        meta: null,
        status: { value: 'unloaded', args: ['--alias', 'Qwen3.8-27B-Q6_K', '-c', '131072'] },
      },
      {
        id: 'Ling-3.0-tiny-Q8_0',
        object: 'model',
        owned_by: 'llamacpp',
        context_length: 131072,
        meta: null,
        status: { value: 'unloaded', args: ['--ctx-size=262144'] },
      },
      {
        id: 'Bielik-11B-v3.1-Instruct.Q6_K',
        object: 'model',
        owned_by: 'llamacpp',
        context_length: 32768,
        meta: null,
        status: { value: 'unloaded', args: ['--ctx-size', '0'] },
      },
    ],
  };

  it('prefers the context a loaded llama.cpp model runs with over its trained window', () => {
    expect(getReportedContext(router.data[0])).toBe(262144);
  });

  it('reads the launch context of a model a llama.cpp router has not loaded', () => {
    expect(getReportedContext(router.data[1])).toBe(131072);
  });

  it('caps the launch context at the trained window', () => {
    expect(getReportedContext(router.data[2])).toBe(131072);
  });

  it('uses the trained window when llama.cpp is told to take the model default', () => {
    expect(getReportedContext(router.data[3])).toBe(32768);
  });

  it('reads vLLM max_model_len and OpenRouter-style context_length', () => {
    expect(getReportedContext({ id: 'qwen', max_model_len: 65536 })).toBe(65536);
    expect(getReportedContext({ id: 'gateway/model', context_length: 200000 })).toBe(200000);
  });

  it('reports nothing for entries without a usable window', () => {
    expect(getReportedContext({ id: 'plain' })).toBeUndefined();
    expect(
      getReportedContext({ id: 'zero', context_length: 0, meta: { n_ctx: 0 } }),
    ).toBeUndefined();
    expect(
      getReportedContext({ id: 'text', context_length: '4096', status: { args: ['-c', 'x'] } }),
    ).toBeUndefined();
  });

  it('maps every reporting model and skips the rest', () => {
    const contexts = processReportedContexts({
      data: [...router.data, { id: 'no-context' }, { context_length: 4096 }, null],
    });
    expect(contexts).toEqual({
      'Qwen4-35B-A3B-Q5_K_S': { context: 262144 },
      'Qwen3.8-27B-Q6_K': { context: 131072 },
      'Ling-3.0-tiny-Q8_0': { context: 131072 },
      'Bielik-11B-v3.1-Instruct.Q6_K': { context: 32768 },
    });
  });

  it('keeps model ids that collide with object keys as plain entries', () => {
    const contexts = processReportedContexts({ data: [{ id: '__proto__', context_length: 8192 }] });
    expect(Object.getPrototypeOf(contexts)).toBe(Object.prototype);
    expect(Object.keys(contexts)).toEqual(['__proto__']);
  });

  it('returns an empty map for a response without a model list', () => {
    expect(processReportedContexts(undefined)).toEqual({});
    expect(processReportedContexts({ models: [] })).toEqual({});
  });

  it('wins over the built-in map once cached as endpoint token config', () => {
    const contexts = processReportedContexts(router) as unknown as EndpointTokenConfig;
    expect(getModelMaxTokens('Qwen4-35B-A3B-Q5_K_S', EModelEndpoint.custom, contexts)).toBe(262144);
    expect(getModelMaxTokens('Qwen4-35B-A3B-Q5_K_S', EModelEndpoint.custom)).not.toBe(262144);
  });
});
