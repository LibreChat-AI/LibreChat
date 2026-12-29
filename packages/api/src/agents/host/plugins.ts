import { logger } from '@librechat/data-schemas';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { getPluginHookSource } from '../hooks/source';

/** Names the plugins and hooks of the process that hands a run over. Older releases send none. */
export const PLUGINS_HEADER = 'x-lc-plugins';
/** Sent when that process requires every guard that its plugins declare. */
export const GUARDS_HEADER = 'x-lc-plugins-required';

/** When each difference was last reported, so that not every run reports it. */
const reported = new Map<string, number>();
const MAX_REPORTED = 100;
const REPORT_AGAIN_MS = 10 * 60_000;

export function describePlugins(): OutgoingHttpHeaders {
  const source = getPluginHookSource();
  const fingerprint = source?.fingerprint?.();
  if (fingerprint === undefined) {
    return {};
  }
  return {
    [PLUGINS_HEADER]: fingerprint,
    ...(source?.requiresGuards?.() === true && { [GUARDS_HEADER]: '1' }),
  };
}

function report(theirs: string, refused: boolean): void {
  const now = Date.now();
  const last = reported.get(theirs);
  if (last !== undefined && now - last < REPORT_AGAIN_MS) {
    return;
  }
  if (reported.size >= MAX_REPORTED) {
    reported.clear();
  }
  reported.set(theirs, now);
  logger.error(
    `[agent host] The web process has other plugins or hooks than this process${
      refused ? ', so its runs are not started' : ''
    }. Both need the same plugin folder, DEPLOYMENT_PLUGIN_HOOKS and agentPlugins settings, and a DEPLOYMENT_PLUGIN_DATA_DIR they can write to. Restart both after a change`,
  );
}

/**
 * Whether this process may execute a run of a process that has the plugins named in `headers`.
 * Different ones are reported, and refused where either process requires every guard. This finds
 * setups that are wrong or outdated; it is no protection from a process that says something untrue.
 */
export function acceptPlugins(headers: IncomingHttpHeaders): boolean {
  const theirs = headers[PLUGINS_HEADER];
  const source = getPluginHookSource();
  const ours = source?.fingerprint?.();
  if (typeof theirs !== 'string' || ours === undefined || theirs === ours) {
    return true;
  }
  const refused = headers[GUARDS_HEADER] === '1' || source?.requiresGuards?.() === true;
  report(theirs, refused);
  return !refused;
}
