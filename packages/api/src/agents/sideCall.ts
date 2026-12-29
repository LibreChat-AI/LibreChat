import { Providers } from '@librechat/agents';
import {
  EModelEndpoint,
  isThinkingOffConfig,
  removeNullishValues,
  supportsGoogleThinkingLevel,
  sideCallModelParametersSchema,
} from 'librechat-data-provider';
import type { TSideCallModelParameters } from 'librechat-data-provider';
import type { ProviderConfigResult } from '~/endpoints/config/providers';
import { resolveCustomEndpointParameters } from '~/endpoints/custom/config';

type ProviderSource = Pick<ProviderConfigResult, 'overrideProvider' | 'customEndpointConfig'>;

/** The fields of a built client config that hold a length or a thinking setting. */
interface BuiltOptions {
  maxTokens?: unknown;
  maxOutputTokens?: unknown;
  thinking?: unknown;
  thinkingConfig?: unknown;
  thinkingBudget?: unknown;
  includeThoughts?: unknown;
  modelKwargs?: { thinking?: unknown };
  additionalModelRequestFields?: unknown;
}

/** What a side call (title, activity, phase or reasoning label) keeps from the built options. */
export interface KeptSideCallOptions {
  /** Whether the built length stays, instead of being stripped or replaced by a default cap. */
  keepsLength: boolean;
  /** Fields to put back after the options meant for the main reply are stripped. */
  options: Record<string, unknown>;
}

/** The Anthropic client refuses a non-streamed request above this length. */
const CLAUDE_MAX_UNSTREAMED_TOKENS = 21_333;
/** The same limit for the oldest thinking models, and room for a default thinking budget. */
const CLAUDE_THINKING_TOKENS = 8_192;
/** Room for the answer next to an explicit thinking budget. */
const CLAUDE_ANSWER_TOKENS = 4_096;

/** Gemini text models that accept a thinking budget of 0; Gemini 2.5 Pro and 3+ always think. */
const geminiThinkingOffPattern = /gemini-2\.5-flash(?!.*(?:image|live|tts|audio))/i;

/** Bedrock's parser forwards names it does not know, and the provider rejects them. */
const bedrockUnsupported: ReadonlySet<string> = new Set([
  'verbosity',
  'thinkingLevel',
  'useResponsesApi',
  'presence_penalty',
  'frequency_penalty',
]);

/** Bedrock request fields that carry a setting other than thinking. */
const bedrockSettingFields: ReadonlySet<string> = new Set([
  'top_k',
  'output_config',
  'reasoning_config',
]);

/** Which builder reads the parameters, and whether its result is sent to an OpenAI-style gateway. */
function getParameterFormat({ overrideProvider, customEndpointConfig }: ProviderSource): {
  format: string;
  gateway: boolean;
} {
  if (customEndpointConfig == null || overrideProvider === Providers.ANTHROPIC) {
    const format = overrideProvider === Providers.VERTEXAI ? Providers.GOOGLE : overrideProvider;
    return { format, gateway: false };
  }
  const params = resolveCustomEndpointParameters(customEndpointConfig, '');
  return { format: params?.defaultParamsEndpoint ?? overrideProvider, gateway: true };
}

// Stored overrides can contain keys that the strict config schema would reject.
const providerSideCallSettings = sideCallModelParametersSchema.strip();

function asksForThinking(parameters: TSideCallModelParameters): boolean {
  return (
    parameters.thinking != null ||
    parameters.thinkingBudget != null ||
    parameters.thinkingLevel != null
  );
}

/** `false` for an explicit off or a lone budget of 0; `undefined` leaves the provider's default. */
function getThinkingFlag({
  thinking,
  thinkingBudget,
}: TSideCallModelParameters): boolean | undefined {
  return thinking ?? (thinkingBudget === 0 ? false : undefined);
}

function getLength(parameters: TSideCallModelParameters): number | undefined {
  return parameters.maxOutputTokens ?? parameters.maxTokens ?? parameters.max_tokens ?? undefined;
}

/**
 * The configured settings of a side call under the names the provider's `getOptions` reads. Each
 * builder knows one name for the length and for `topP`, while the config accepts all of them.
 * Returns an empty object without a block, so the call is then built exactly as before.
 */
export function getSideCallParameters({
  model,
  source,
  parameters,
}: {
  model?: string;
  source: ProviderSource;
  parameters?: TSideCallModelParameters | null;
}): Record<string, unknown> {
  if (parameters == null) {
    return {};
  }
  const parsed = providerSideCallSettings.safeParse(parameters);
  if (!parsed.success) {
    return {};
  }
  const settings = removeNullishValues(parsed.data, true);
  const { max_tokens: _m, maxTokens: _t, maxOutputTokens: _o, top_p, ...rest } = settings;
  const { stop, effort, thinking: _thinking, thinkingBudget, thinkingLevel, ...basic } = rest;
  const { format, gateway } = getParameterFormat(source);
  const length = getLength(settings);
  const thinking = getThinkingFlag(settings);
  const topP = settings.topP ?? top_p;

  if (format === EModelEndpoint.anthropic) {
    const asked = asksForThinking(settings);
    /** Claude's builder thinks by default and then drops `topP`/`topK`. Thinking that nobody asked
     *  for is turned off here, except beside `effort`, which the off state can lower. */
    const quiet = !asked && (gateway || effort == null || topP != null || settings.topK != null);
    const thinkingLength = Math.min(
      CLAUDE_MAX_UNSTREAMED_TOKENS,
      Math.max(CLAUDE_THINKING_TOKENS, (thinkingBudget ?? 0) + CLAUDE_ANSWER_TOKENS),
    );
    return removeNullishValues({
      ...basic,
      topP,
      stop,
      effort,
      thinkingBudget,
      thinking: quiet ? false : thinking,
      maxOutputTokens: length ?? (asked ? thinkingLength : undefined),
    });
  }

  if (format === EModelEndpoint.google) {
    const disabled =
      gateway &&
      thinking === false &&
      settings.reasoning_effort == null &&
      geminiThinkingOffPattern.test(model ?? '');
    return removeNullishValues({
      ...basic,
      ...(disabled && { reasoning_effort: 'none' }),
      topP,
      thinking,
      thinkingLevel,
      thinkingBudget,
      stopSequences: stop,
      maxOutputTokens: length,
      /** The gateway request takes its length from `maxTokens`. */
      maxTokens: gateway ? length : undefined,
    });
  }

  if (format === EModelEndpoint.bedrock) {
    const supported = Object.entries(basic).filter(([key]) => !bedrockUnsupported.has(key));
    return removeNullishValues({
      ...Object.fromEntries(supported),
      topP,
      stop,
      effort,
      thinking,
      thinkingBudget,
      maxTokens: length,
    });
  }

  return removeNullishValues({ ...basic, topP, stop, maxTokens: length });
}

/** Whether the built request really thinks, whatever the block asked for. */
function isThinking(
  built: BuiltOptions,
  parameters: TSideCallModelParameters,
  format: string,
  model: string,
): boolean {
  if (format === EModelEndpoint.google) {
    return (
      getThinkingFlag(parameters) !== false &&
      (parameters.thinkingBudget !== 0 || supportsGoogleThinkingLevel(model))
    );
  }
  const fields = built.additionalModelRequestFields;
  const candidates = [
    built.thinking,
    built.modelKwargs?.thinking,
    typeof fields === 'object' && fields != null && 'thinking' in fields
      ? fields.thinking
      : undefined,
  ];
  return candidates.some(
    (thinking) =>
      typeof thinking === 'object' && thinking != null && !isThinkingOffConfig(thinking),
  );
}

/**
 * Picks what a side call keeps from its built options because the configured block asks for it.
 * Everything else that titles and labels strip stays stripped.
 */
export function keepSideCallOptions({
  model = '',
  source,
  provider,
  llmConfig,
  parameters,
}: {
  model?: string;
  source: ProviderSource;
  /** The provider the built options run on, which tells Vertex AI from the Gemini API. */
  provider?: string;
  llmConfig?: BuiltOptions | null;
  parameters?: TSideCallModelParameters | null;
}): KeptSideCallOptions {
  if (parameters == null || llmConfig == null) {
    return { keepsLength: false, options: {} };
  }
  const options: Record<string, unknown> = {};
  const { format, gateway } = getParameterFormat(source);
  const asked = asksForThinking(parameters);
  const thinks = asked && isThinking(llmConfig, parameters, format, model);
  const keepsLength = getLength(parameters) != null || thinks;

  if (keepsLength && llmConfig.maxTokens != null) {
    options.maxTokens = llmConfig.maxTokens;
  } else if (keepsLength) {
    options.maxOutputTokens = llmConfig.maxOutputTokens;
  }

  if (asked) {
    options.thinking = llmConfig.thinking;
    options.thinkingConfig = llmConfig.thinkingConfig;
    options.thinkingBudget = llmConfig.thinkingBudget;
    options.includeThoughts = llmConfig.includeThoughts;
  }

  /** The Gemini builder only leaves thinking out, and these models then think by default. */
  if (
    asked &&
    !thinks &&
    !gateway &&
    format === EModelEndpoint.google &&
    geminiThinkingOffPattern.test(model)
  ) {
    if (provider === Providers.VERTEXAI) {
      options.thinkingBudget = 0;
    } else {
      options.thinkingConfig = { thinkingBudget: 0, includeThoughts: false };
    }
  }

  const fields = llmConfig.additionalModelRequestFields;
  if (typeof fields === 'object' && fields != null) {
    const kept = Object.entries(fields).filter(([key]) => asked || bedrockSettingFields.has(key));
    if (kept.length > 0) {
      options.additionalModelRequestFields = Object.fromEntries(kept);
    }
  }

  return { keepsLength, options: removeNullishValues(options) };
}
