import { logger } from '@librechat/data-schemas';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { getPluginHookSource } from '../hooks/source';

/** Names the plugins and hooks of the process that hands a run over. Older releases send none. */
export const PLUGINS_HEADER = 'x-lc-plugins';

/** Differences that were reported, so that each is reported once and not with every run. */
const reported = new Set<string>();
const MAX_REPORTED = 100;

export function describePlugins(): OutgoingHttpHeaders {
  const fingerprint = getPluginHookSource()?.fingerprint?.();
  return fingerprint === undefined ? {} : { [PLUGINS_HEADER]: fingerprint };
}

/**
 * Whether this process may execute a run of a process that has the plugins named in `headers`.
 * Different ones are reported, and refused where the operator requires every guard.
 */
export function acceptPlugins(headers: IncomingHttpHeaders): boolean {
  const theirs = headers[PLUGINS_HEADER];
  const source = getPluginHookSource();
  const ours = source?.fingerprint?.();
  if (typeof theirs !== 'string' || ours === undefined || theirs === ours) {
    return true;
  }
  const refused = source?.requiresGuards?.() === true;
  if (!reported.has(theirs) && reported.size < MAX_REPORTED) {
    reported.add(theirs);
    logger.error(
      `[agent host] The web process has other plugins or hooks than this process${
        refused ? ', so its runs wait' : ''
      }. Give both the same plugin folder, DEPLOYMENT_PLUGIN_HOOKS and agentPlugins settings, and restart both`,
    );
  }
  return !refused;
}
