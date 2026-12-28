import { readFileSync } from 'node:fs';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RunHostTarget } from './client';
import { assertServiceTokens } from './intake';
import { assertRunHostKeys } from './secrets';

export interface RunHostSettings {
  /** Every token either side accepts. The first one is the one that is sent. */
  tokens: string[];
  host: RunHostTarget;
  web: RunHostTarget;
  /** How long the run process waits for the web process to queue work. */
  queueTimeoutMs: number;
  /** How long the run process waits for a token of a run's user. */
  tokenTimeoutMs: number;
  /** How long a run that has ended may still ask for tokens, for tools that outlive it. */
  ticketGraceMs: number;
  /** How often either side of a program's connection says that it is there. */
  programPingMs: number;
  /** After how long without a sign of the other side that connection ends, and the program. */
  programIdleMs: number;
  /** How long the run process sends a charge again while nothing answers. */
  chargeAwayMs: number;
  /** How long it sends one again that the web process could not write. */
  chargeFailedMs: number;
}

/**
 * Reads how long queued work waits for a run process, in minutes, as the setting stands now. Where
 * runs execute in the web process nothing can be away, and nothing waits.
 */
export function bindHostWait(
  getAppConfig: (options: { baseOnly: true }) => Promise<Pick<AppConfig, 'endpoints'> | undefined>,
): () => Promise<number> {
  return async () => {
    const config = await getAppConfig({ baseOnly: true });
    return config?.endpoints?.agents?.host?.startWithinMinutes ?? 0;
  };
}

/**
 * The deployment's `endpoints.agents.host`, or nothing when runs execute in the web process.
 * Both processes call this at start. Each refuses a token that the other would not accept, and a
 * setup in which the web process could not show, stop or resume a run that executes elsewhere.
 * `AGENT_HOST_TOKEN`, where it is set, takes the place of the token file.
 */
export function readRunHostSettings(
  agents: Pick<TAgentsEndpoint, 'host' | 'checkpointer'> | undefined,
  sharedStreams: boolean,
  env: Readonly<Record<string, string | undefined>>,
): RunHostSettings | undefined {
  const settings = agents?.host;
  if (!settings) return;
  if (!sharedStreams) {
    throw new Error('endpoints.agents.host needs USE_REDIS and USE_REDIS_STREAMS');
  }
  if (agents.checkpointer?.type === 'memory') {
    throw new Error('endpoints.agents.host cannot be used with an in-memory checkpointer');
  }
  if (settings.programIdleMs < 2 * settings.programPingMs) {
    throw new Error(
      'endpoints.agents.host.programIdleMs must be at least twice as long as programPingMs',
    );
  }
  assertRunHostKeys(env);
  const given = env.AGENT_HOST_TOKEN?.trim() || readFileSync(settings.tokenFile, 'utf8');
  const tokens = given
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const [token] = tokens;
  if (!token) throw new Error('endpoints.agents.host.tokenFile holds no token');
  assertServiceTokens(tokens);
  return {
    tokens,
    host: { url: settings.url, token },
    web: { url: settings.webUrl, token },
    queueTimeoutMs: settings.queueTimeoutMs,
    tokenTimeoutMs: settings.tokenTimeoutMs,
    ticketGraceMs: settings.ticketGraceMs,
    programPingMs: settings.programPingMs,
    programIdleMs: settings.programIdleMs,
    chargeAwayMs: settings.chargeAwayMs,
    chargeFailedMs: settings.chargeFailedMs,
  };
}
