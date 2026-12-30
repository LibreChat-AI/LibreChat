import { isForcedTemporaryRetention, toolRatingSchema } from 'librechat-data-provider';
import type { TToolRating } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RaterOptions, ToolRater } from './rater';
import type { CollectedCharge } from '../chat/usage';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { isLangfuseMetricsOnlyPrivacy } from '~/langfuse/policy';
import { protectsChatTelemetry } from '~/protection/telemetry';
import { warnOnce } from '~/endpoints/address';
import { createRatingModel } from './model';
import { createRater } from './rater';
import { createTeller } from './tell';

export interface RunRaterOptions extends Pick<RaterOptions, 'signal' | 'rated' | 'save'> {
  appConfig?: AppConfig;
  isTemporary: boolean;
  /** The notes that an earlier part of the answer had about doubts. */
  told?: number;
  /** Finds the price of a model. Without one, what the ratings use is recorded but not charged. */
  getValueKey: (model: string) => string | undefined;
  charge: (charge: CollectedCharge) => Promise<unknown>;
}

/**
 * Whether tool calls may be shown to the rating service. It gets them as they are, so it is ruled out
 * wherever a trace is ruled out or gets them masked: in a deployment that protects chat content
 * (`filters`, `messageFilter.pii`, output protection) or keeps content out of traces
 * (`langfuse.privacy.mode: metricsOnly`), and for a temporary chat.
 */
function mayRate(appConfig: AppConfig, isTemporary: boolean): boolean {
  return (
    !isTemporary &&
    !isForcedTemporaryRetention(appConfig.interfaceConfig?.retentionMode) &&
    !protectsChatTelemetry(appConfig) &&
    !isLangfuseMetricsOnlyPrivacy(appConfig)
  );
}

function getRates(
  { price }: TToolRating,
  model: string,
  getValueKey: RunRaterOptions['getValueKey'],
): CollectedCharge['endpointTokenConfig'] {
  if (price != null) return { [model]: { prompt: price, completion: 0 } };
  if (getValueKey(model)) return;
  warnOnce(
    `[toolRating] "${model}" has no known price, so what tool call ratings use is recorded but not charged. Set "endpoints.agents.toolRating.price" to charge it.`,
  );
  return { [model]: { prompt: 0, completion: 0 } };
}

/** The rater of one run, or nothing when the deployment does not rate this run's tool calls. */
export function createRunRater({
  save,
  told,
  rated,
  signal,
  charge,
  appConfig,
  isTemporary,
  getValueKey,
}: RunRaterOptions): ToolRater | undefined {
  const stored = appConfig?.endpoints?.agents?.toolRating;
  if (!appConfig || stored?.enabled !== true || !mayRate(appConfig, isTemporary)) return;
  /** What the admin panel saves is merged as it is, without the defaults. */
  const { data: settings } = toolRatingSchema.safeParse(stored);
  if (!settings) return void warnOnce('[toolRating] Tool calls are not rated: invalid settings');
  const model = createRatingModel(settings, appConfig);
  if (!model) return;
  /** A server of one's own may need no model name, but a charge does. */
  const name = model.model || settings.provider;
  const rater = createRater({
    save,
    model,
    rated,
    signal,
    limits: settings,
    charge: ({ inputTokens, outputTokens }) =>
      charge({
        model: name,
        context: 'tool-rating',
        crossEndpoint: true,
        balance: getBalanceConfig(appConfig),
        transactions: getTransactionsConfig(appConfig),
        endpointTokenConfig: getRates(settings, name, getValueKey),
        collectedUsage: [{ model: name, input_tokens: inputTokens, output_tokens: outputTokens }],
      }),
  });
  const teller = createTeller(settings.tellAgent, told);
  return teller ? { ...rater, teller } : rater;
}
