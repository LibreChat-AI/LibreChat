import { logger } from '@librechat/data-schemas';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MCPServers, ParsedServerConfig } from '~/mcp/types';
import type { ProgramStarter } from '~/mcp/program';
import type { RunHostSettings } from './settings';
import { createProgramStarter } from './program';
import { MCPConnection } from '~/mcp/connection';
import { isStdioOptions } from '~/mcp/program';

const FIRST_DELAY_MS = 2000;
const MAX_DELAY_MS = 30_000;
/** Tries after the host has answered, about three minutes: an older one may still be replaced. */
const TRIES = 8;

/** What the MCP registry does with a server that could not be reached when the app started. */
export interface FailedServers {
  getServerConfig(name: string): Promise<ParsedServerConfig | undefined>;
  recoverServerConfig(
    name: string,
    config: ParsedServerConfig,
  ): Promise<ParsedServerConfig | undefined>;
}

interface Recovery {
  servers: MCPServers;
  registry: FailedServers;
  /** Makes the tools of recovered servers known. */
  publish: () => Promise<unknown>;
}

export interface HostPrograms {
  start: ProgramStarter;
  /**
   * Brings back the programs that this process asked for before the agent host was up. They are
   * looked at when the app starts, and after that only when a person reconnects one.
   */
  recover(recovery: Recovery): Promise<void>;
}

async function isReady(url: string): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(MAX_DELAY_MS);
    const { ok, body } = await fetch(new URL('/readyz', url), { signal, redirect: 'manual' });
    await body?.cancel();
    return ok;
  } catch {
    return false;
  }
}

/** Runs the programs of MCP servers in the agent host. Without one there is nothing to hand in. */
export function createHostPrograms(
  settings?: Pick<RunHostSettings, 'host' | 'programPingMs' | 'programIdleMs'>,
  firstDelayMs: number = FIRST_DELAY_MS,
): HostPrograms | undefined {
  const start = createProgramStarter(settings);
  if (!settings || !start) return;

  const { url } = settings.host;

  async function recover({ servers, registry, publish }: Recovery): Promise<void> {
    /** The names of those that did not start, after another try where `again` is set. */
    const check = async (names: string[], again: boolean): Promise<string[]> => {
      const failed = await Promise.all(
        names.map(async (name) => {
          const config = await registry.getServerConfig(name);
          if (!config?.inspectionFailed) return false;
          if (!again) return true;
          /** The tries of the start stop further ones for a while, though the host answers now. */
          MCPConnection.clearCooldown(name);
          return !(await registry.recoverServerConfig(name, config));
        }),
      );
      return names.filter((_, index) => failed[index]);
    };

    const programs = Object.keys(servers).filter((name) => isStdioOptions(servers[name]));
    let failed = await check(programs, false);
    let delay = firstDelayMs;
    for (let tries = 0; failed.length > 0 && tries < TRIES; ) {
      await sleep(delay, undefined, { ref: false });
      delay = Math.min(delay * 2, MAX_DELAY_MS);
      if (!(await isReady(url))) continue;
      tries++;
      const left = await check(failed, true);
      if (left.length < failed.length) await publish();
      failed = left;
    }
    if (failed.length > 0) {
      logger.warn(`[agent host] These MCP programs still do not run: ${failed.join(', ')}`);
    }
  }

  return {
    start,
    recover: (recovery) =>
      recover(recovery).catch((error) => {
        logger.error('[agent host] Failed to bring back MCP programs:', error);
      }),
  };
}
