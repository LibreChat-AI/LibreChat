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

/** Agent writes, execution and the builder must select the same profile.
 * OpenRouter shares OpenAI names but also accepts cache preferences. */
export function resolveAgentParameterProfile(
  provider: string,
  customParams?: { defaultParamsEndpoint?: string },
) {
  const family = resolveParameterFamily(provider, customParams);
  const openRouter =
    family === 'openai' &&
    (provider.toLowerCase() === 'openrouter' ||
      customParams?.defaultParamsEndpoint?.toLowerCase() === 'openrouter');
  return { family, openRouter };
}
