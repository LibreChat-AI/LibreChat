import { AgentCapabilities, EModelEndpoint, visualsConfigSchema } from 'librechat-data-provider';
import type { TCustomVisuals } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { OriginEnv } from './origin/link';
import { configuredOrigin, configuredTokens } from './origin/link';

const wants = (config?: AppConfig | null): config is AppConfig =>
  config?.endpoints?.[EModelEndpoint.agents]?.capabilities?.includes(
    AgentCapabilities.custom_visuals,
  ) === true;

/**
 * Whether agents may draw visuals of their own, and what the browser needs for it. The instructions
 * of a run, a signed-in page and a shared chat all ask here, with the configuration of the role and
 * tenant that it is for, so a page never draws what the server does not allow.
 */
export function customVisualsOf(
  config?: AppConfig | null,
  { DOMAIN_CLIENT, DOMAIN_SERVER, CREDS_KEY, CREDS_KEY_PREVIOUS }: NodeJS.ProcessEnv = process.env,
): TCustomVisuals | undefined {
  if (!wants(config)) {
    return undefined;
  }
  const env: OriginEnv = { DOMAIN_CLIENT, DOMAIN_SERVER, CREDS_KEY, CREDS_KEY_PREVIOUS };
  const origin = configuredOrigin(env, config);
  /** Without its own key the server keeps the address closed. */
  if (!origin.ok || !configuredTokens(env)) {
    return undefined;
  }
  return {
    ...visualsConfigSchema.parse(config.visuals ?? {}).custom,
    url: `${origin.value.of('visual')}/exhibit/visual`,
  };
}

/** Whether they are turned on without an address that they could be drawn on. */
export const lacksVisualsAddress = (config?: AppConfig, env?: NodeJS.ProcessEnv): boolean =>
  wants(config) && customVisualsOf(config, env) === undefined;
