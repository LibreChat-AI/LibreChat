import { eReasoningEffortSchema } from 'librechat-data-provider';
import type { ReasoningConfig, ResponseSettings } from './types';

/** What a response reports for a run that sets none of them: the defaults of the protocol. */
export const DEFAULT_RESPONSE_SETTINGS: ResponseSettings = {
  temperature: 1,
  top_p: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  reasoning: null,
  max_output_tokens: null,
};

const number = (...values: unknown[]) =>
  values.find((value): value is number => typeof value === 'number');

const at = (value: unknown, key: string): unknown =>
  value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;

/** The level of reasoning a model is called with, from wherever its provider's client keeps it. */
function readReasoning(used: object, extra: unknown): ReasoningConfig | null {
  const fields = at(used, 'additionalModelRequestFields');
  const level = [
    at(at(used, 'reasoning'), 'effort'),
    at(at(extra, 'reasoning'), 'effort'),
    at(used, 'reasoning_effort'),
    at(extra, 'reasoning_effort'),
    at(at(at(used, 'invocationKwargs'), 'output_config'), 'effort'),
    at(at(fields, 'output_config'), 'effort'),
    at(fields, 'reasoning_config'),
    at(at(used, 'thinkingConfig'), 'thinkingLevel'),
  ].find((value): value is string => typeof value === 'string' && value !== '');
  const { data: effort } = eReasoningEffortSchema.safeParse(level?.toLowerCase());
  return effort ? { effort } : null;
}

/** Reads the settings of a run from the parameters its model is called with, whose names depend on
 *  the provider. */
export function readResponseSettings(parameters: object | null | undefined): ResponseSettings {
  const used: Record<string, unknown> = { ...parameters };
  const { modelKwargs } = used;
  const extra: Record<string, unknown> = typeof modelKwargs === 'object' ? { ...modelKwargs } : {};
  const defaults = DEFAULT_RESPONSE_SETTINGS;
  return {
    temperature: number(used.temperature) ?? defaults.temperature,
    top_p: number(used.topP) ?? defaults.top_p,
    presence_penalty: number(used.presencePenalty) ?? defaults.presence_penalty,
    frequency_penalty: number(used.frequencyPenalty) ?? defaults.frequency_penalty,
    reasoning: readReasoning(used, extra),
    max_output_tokens:
      number(
        used.maxTokens,
        used.maxOutputTokens,
        extra.max_output_tokens,
        extra.max_completion_tokens,
      ) ?? defaults.max_output_tokens,
  };
}
