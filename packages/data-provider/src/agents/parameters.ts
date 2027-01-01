import { z } from 'zod';
import { tConversationSchema } from '../schemas';

export type ParameterFamily = 'openai' | 'anthropic' | 'google' | 'bedrock' | 'mistral';

const aliases: Readonly<Record<string, string>> = {
  max_context_tokens: 'maxContextTokens',
  frequencyPenalty: 'frequency_penalty',
  presencePenalty: 'presence_penalty',
  thinking_budget: 'thinkingBudget',
  top_k: 'topK',
  stopSequences: 'stop',
  stop_sequences: 'stop',
  reasoningEffort: 'reasoning_effort',
  reasoningSummary: 'reasoning_summary',
  reasoningMode: 'reasoning_mode',
  reasoningContext: 'reasoning_context',
};

function knownFamily(provider: string): ParameterFamily | undefined {
  switch (provider.toLowerCase()) {
    case 'openai':
    case 'azureopenai':
      return 'openai';
    case 'anthropic':
      return 'anthropic';
    case 'google':
    case 'vertexai':
      return 'google';
    case 'bedrock':
      return 'bedrock';
    case 'mistral':
    case 'mistralai':
      return 'mistral';
    default:
      return undefined;
  }
}

/** The name under which a family of providers knows a setting that others call differently. */
export function agentParameterKey(key: string, family: ParameterFamily): string {
  if (key === 'topP' || key === 'top_p') {
    return family === 'openai' ? 'top_p' : 'topP';
  }
  if (['max_tokens', 'maxTokens', 'maxOutputTokens', 'max_output_tokens'].includes(key)) {
    if (family === 'openai') {
      return 'max_tokens';
    }
    return family === 'bedrock' || family === 'mistral' ? 'maxTokens' : 'maxOutputTokens';
  }
  return Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : key;
}

/** Which set of parameter names and ranges a provider's settings follow. */
function resolveParameterFamily(
  provider: string,
  customParams?: { defaultParamsEndpoint?: string },
): ParameterFamily {
  const nativeFamily =
    knownFamily(provider) ?? (provider.toLowerCase().startsWith('mistral') ? 'mistral' : undefined);
  const override = customParams?.defaultParamsEndpoint?.toLowerCase() ?? '';
  if (nativeFamily === 'mistral') {
    if (override === 'openrouter') {
      return 'openai';
    }
    const overrideFamily = knownFamily(override);
    return overrideFamily != null && overrideFamily !== 'openai' ? overrideFamily : 'mistral';
  }
  return (
    ((nativeFamily == null || nativeFamily === 'openai') && knownFamily(override)) ||
    nativeFamily ||
    'openai'
  );
}

type Fields = Readonly<Record<string, z.ZodTypeAny>>;

const flat = tConversationSchema.shape;
const tokens = z.number().finite().int().nonnegative();
const probability = z.number().finite().min(0).max(1);
const unitTemperature = flat.temperature.pipe(probability);
const penalty = z.number().finite().min(-2).max(2);
const region = z
  .string()
  .max(63)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+-\d+$/);
const common: Fields = {
  maxContextTokens: flat.maxContextTokens.pipe(z.number().finite().int().min(-1)),
  fileTokenLimit: flat.fileTokenLimit.pipe(tokens),
  resendFiles: flat.resendFiles,
  imageDetail: flat.imageDetail,
  promptPrefix: flat.promptPrefix,
  disableStreaming: flat.disableStreaming,
};
const openai: Fields = {
  ...common,
  temperature: flat.temperature.pipe(z.number().finite().min(0).max(2)),
  top_p: flat.top_p.pipe(probability),
  frequency_penalty: flat.frequency_penalty.pipe(penalty),
  presence_penalty: flat.presence_penalty.pipe(penalty),
  max_tokens: flat.max_tokens.pipe(tokens),
  stop: flat.stop,
  reasoning_effort: flat.reasoning_effort,
  reasoning_summary: flat.reasoning_summary,
  reasoning_mode: flat.reasoning_mode,
  reasoning_context: flat.reasoning_context,
  verbosity: flat.verbosity,
  useResponsesApi: flat.useResponsesApi,
  web_search: flat.web_search,
};
const openrouter: Fields = {
  ...openai,
  promptCache: flat.promptCache,
  promptCacheTtl: flat.promptCacheTtl,
};
const anthropic: Fields = {
  ...common,
  temperature: unitTemperature,
  topP: flat.topP.pipe(probability),
  topK: flat.topK.pipe(tokens),
  maxOutputTokens: flat.maxOutputTokens.pipe(tokens),
  stop: flat.stop,
  promptCache: flat.promptCache,
  promptCacheTtl: flat.promptCacheTtl,
  thinking: flat.thinking,
  thinkingBudget: flat.thinkingBudget.pipe(tokens),
  effort: flat.effort,
  thinkingDisplay: flat.thinkingDisplay,
  web_search: flat.web_search,
};
const google: Fields = {
  ...common,
  temperature: flat.temperature.pipe(z.number().finite().min(0).max(2)),
  topP: flat.topP.pipe(probability),
  topK: flat.topK.pipe(tokens),
  maxOutputTokens: flat.maxOutputTokens.pipe(tokens),
  stop: flat.stop,
  thinking: flat.thinking,
  thinkingBudget: flat.thinkingBudget.pipe(z.number().finite().int().min(-1)),
  thinkingLevel: flat.thinkingLevel,
  web_search: flat.web_search,
  url_context: flat.url_context,
};
const bedrock: Fields = {
  ...common,
  region,
  reasoning_effort: flat.reasoning_effort,
  temperature: unitTemperature,
  topP: flat.topP.pipe(probability),
  topK: flat.topK.pipe(tokens),
  maxTokens: flat.maxTokens.pipe(tokens),
  stop: flat.stop,
  system: flat.system,
  promptCache: flat.promptCache,
  promptCacheTtl: flat.promptCacheTtl,
};
const bedrockAnthropic: Fields = {
  ...bedrock,
  thinking: flat.thinking,
  thinkingBudget: flat.thinkingBudget.pipe(tokens),
  effort: flat.effort,
  thinkingDisplay: flat.thinkingDisplay,
};
const mistral: Fields = {
  ...common,
  temperature: unitTemperature,
  topP: flat.topP.pipe(probability),
  maxTokens: flat.maxTokens.pipe(tokens),
  stop: flat.stop,
};

const profiles: Record<ParameterFamily, Fields> = { openai, anthropic, google, bedrock, mistral };
export const agentInferenceKeys: ReadonlySet<string> = new Set(
  Object.values(profiles).flatMap((fields) => Object.keys(fields)),
);

/** Agent writes, execution and the builder must select the same profile.
 * OpenRouter shares OpenAI names but also accepts cache preferences. */
export function resolveAgentParameterProfile(
  provider: string,
  customParams?: { defaultParamsEndpoint?: string },
  model = '',
) {
  const family = resolveParameterFamily(provider, customParams);
  const openRouter =
    family === 'openai' &&
    (provider.toLowerCase() === 'openrouter' ||
      customParams?.defaultParamsEndpoint?.toLowerCase() === 'openrouter');
  const isBedrockAnthropic = family === 'bedrock' && /anthropic|claude/i.test(model);
  let fields = openRouter ? openrouter : profiles[family];
  if (isBedrockAnthropic) {
    fields = bedrockAnthropic;
  }
  return {
    family,
    openRouter,
    fields,
    isBedrockAnthropic,
    maxTemperature: fields.temperature === unitTemperature ? 1 : 2,
  };
}
