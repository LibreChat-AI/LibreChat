import {
  callerMay,
  resolveAgentParameterProfile,
  agentParameterKey,
  omitsSamplingParameters,
  supportsAdaptiveThinking,
  getBedrockClaudeMaxOutput,
  anthropicSettings,
} from 'librechat-data-provider';
import type { Agent, TEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RemoteReasoningDeps } from './reasoning';
import { resolveAgentInferenceParameters } from '../inference';
import { getAgentLockedFields } from '~/modelSpecs/locks';
import { resolveRemoteReasoning } from './reasoning';
import { getAgentInferencePolicy } from '../input';
import { getProviderConfig } from '~/endpoints';

/** The settings that a caller may send with a request, under the names that both APIs share. */
export interface CallerParameters {
  temperature?: number | null;
  top_p?: number | null;
  presence_penalty?: number | null;
  frequency_penalty?: number | null;
  /** The most tokens the model may write in one call. */
  max_tokens?: number | null;
  effort?: string | null;
}

type Settings = Record<string, unknown>;

const REASONING_KEYS = [
  'reasoning_effort',
  'effort',
  'thinkingLevel',
  'thinking',
  'thinkingBudget',
] as const;

/** Claude needs at least this much room to think, inside its output limit. */
const MIN_THINKING_BUDGET = 1024;

const CLAUDE_4_PLUS =
  /claude-(?:(?:opus|sonnet|haiku)[-.]?[4-9]|[4-9](?:[-.]\d+)?-(?:opus|sonnet|haiku))/;

const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && value > 0 ? value : undefined;

/**
 * The agent's parameters with those of a caller that its model takes. A value that does not fit
 * is left out, so it never costs the agent its own. `undefined` marks a setting of the agent that
 * cannot go together with one of the caller's.
 */
export function applyCallerParameters(params: {
  own: Settings;
  model: string;
  caller: Omit<CallerParameters, 'effort'>;
  provider: string;
  customParams?: TEndpoint['customParams'];
  /** The fields an admin has locked, under any of their names. */
  locked?: ReadonlySet<string>;
  /** `own` with the caller's effort, which turns the thinking of Claude on. */
  reasoned?: Settings;
}): Settings {
  const { model, locked, caller, provider, reasoned, customParams } = params;
  const own = reasoned ?? params.own;
  const target = { provider, model, customParams };
  const { family } = resolveAgentParameterProfile(provider, customParams);
  const key = (name: string) => agentParameterKey(name, family);
  const lockedKeys = new Set([...(locked ?? [])].map(key));
  const { parameters: fitting } = resolveAgentInferenceParameters({
    ...target,
    parameters: { ...caller },
  });
  const added = new Map(Object.entries(fitting).filter(([name]) => !lockedKeys.has(name)));
  const { parameters: current } = resolveAgentInferenceParameters({ ...target, parameters: own });
  const claude = /claude/i.test(model) && (family === 'anthropic' || family === 'bedrock');
  const topP = key('top_p');
  const limit = key('max_tokens');

  const asked = positive(added.get(limit));
  if (asked != null) {
    let ceiling = positive(current[limit]);
    if (ceiling == null && claude) {
      ceiling =
        family === 'bedrock'
          ? getBedrockClaudeMaxOutput(model)
          : anthropicSettings.maxOutputTokens.reset(model);
    }
    added.set(limit, Math.min(asked, ceiling ?? asked));
  }

  const patch: Settings = {};
  const thinks =
    claude &&
    !omitsSamplingParameters(model) &&
    (/claude-3[-.]7/.test(model) || CLAUDE_4_PLUS.test(model)) &&
    current.thinking !== false;
  const room = positive(added.get(limit));
  let thinking = thinks;
  if (thinks && room != null && !supportsAdaptiveThinking(model)) {
    const budget = positive(current.thinkingBudget) ?? anthropicSettings.thinkingBudget.default;
    if (budget >= room) {
      const smaller = Math.floor(room * 0.9);
      const fits = smaller >= MIN_THINKING_BUDGET;
      const affected = fits ? (['thinkingBudget'] as const) : REASONING_KEYS;
      if (affected.some((name) => lockedKeys.has(name))) {
        added.delete(limit);
      } else {
        thinking = fits;
        Object.assign(patch, fits ? { thinkingBudget: smaller } : { thinking: false });
      }
    }
  }
  if (thinking) {
    /** Claude refuses them while it thinks. */
    added.delete('temperature');
    added.delete(topP);
    if (reasoned) {
      const sampling = ['temperature', topP, 'topK'];
      if (sampling.some((name) => lockedKeys.has(name) && current[name] != null)) {
        return applyCallerParameters({ ...params, reasoned: undefined });
      }
      Object.assign(patch, Object.fromEntries(sampling.map((name) => [name, undefined])));
    }
  } else if (CLAUDE_4_PLUS.test(model)) {
    /** These models refuse the two together, even at their defaults. */
    const [counts, yields] = added.has('temperature')
      ? ['temperature', topP]
      : [topP, 'temperature'];
    if (lockedKeys.has(yields) && current[yields] != null) {
      added.delete(counts);
    } else if (added.has(counts)) {
      added.delete(yields);
      patch[yields] = undefined;
    }
  }

  for (const [name, value] of added) {
    patch[name] = value;
  }
  for (const name of Object.keys(own)) {
    if (key(name) !== name && key(name) in patch) {
      patch[name] = undefined;
    }
  }
  return { ...own, ...patch };
}

/**
 * The model parameters of a run whose caller asks for some of their own, or nothing when all of
 * the agent's stay: the caller asks for none, or the owner or an admin does not allow it.
 */
export async function resolveCallerParameters(
  { agent, caller }: { agent: Agent; caller: CallerParameters },
  { appConfig, ...deps }: RemoteReasoningDeps & { appConfig?: AppConfig },
): Promise<Settings | undefined> {
  const { effort, ...parameters } = caller;
  const asksParameters = Object.values(parameters).some((value) => value != null);
  if ((effort == null && !asksParameters) || !callerMay(agent, 'parameters')) {
    return undefined;
  }
  const locked = getAgentLockedFields(appConfig?.modelSpecs, agent.id);
  const applied =
    effort == null || REASONING_KEYS.some((key) => locked.has(key))
      ? undefined
      : await resolveRemoteReasoning({ agent, effort }, deps);
  if (!asksParameters && !applied) {
    return undefined;
  }
  const { customEndpointConfig } = getProviderConfig({ provider: agent.provider, appConfig });
  return applyCallerParameters({
    ...getAgentInferencePolicy(agent.provider, appConfig, customEndpointConfig),
    own: { ...agent.model_parameters },
    model: agent.model ?? '',
    reasoned: applied,
    caller: parameters,
    locked,
  });
}
