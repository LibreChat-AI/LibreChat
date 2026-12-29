import { logger } from '@librechat/data-schemas';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MCPServers, ParsedServerConfig, ProgramStarter } from '~/mcp/types';
import type { ProgramPlace } from './program';
import { MCPConnection } from '~/mcp/connection';
import { isStdioOptions } from '~/mcp/program';
import { askPlace } from './program';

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
  /** The name of the place where they run. */
  place: string;
  start: ProgramStarter;
  /**
   * Brings back the programs that this process asked for before their place was up. They are
   * looked at when the app starts, and after that only when a person reconnects one.
   */
  recover(recovery: Recovery): Promise<void>;
}

function isReady(place: ProgramPlace): Promise<boolean> {
  return new Promise((resolve) => {
    const request = askPlace({ url: place.url }, '/readyz');
    request.setTimeout(MAX_DELAY_MS, () => request.destroy(new Error('timeout')));
    request.once('error', () => resolve(false));
    request.once('response', (answer) => {
      answer.resume();
      resolve(answer.statusCode === 200);
    });
    request.end();
  });
}

/** Runs the programs of MCP servers in another place, and brings them back once it is up. */
export function createRemotePrograms(
  place: ProgramPlace,
  start: ProgramStarter,
  firstDelayMs: number = FIRST_DELAY_MS,
): HostPrograms {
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
      if (!(await isReady(place))) continue;
      tries++;
      const left = await check(failed, true);
      if (left.length < failed.length) await publish();
      failed = left;
    }
    if (failed.length > 0) {
      logger.warn(`[${place.name}] These MCP programs still do not run: ${failed.join(', ')}`);
    }
  }

  return {
    start,
    place: place.name,
    recover: (recovery) =>
      recover(recovery).catch((error) => {
        logger.error(`[${place.name}] Failed to bring back MCP programs:`, error);
      }),
  };
}
