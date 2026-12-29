import { EXHIBITS_CONFIG_KEY } from 'librechat-data-provider';
import type { TArtifactLive, TArtifactVersion } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ArtifactFailed, ArtifactOutcome } from '../service';
import type { DraftFile } from '../syntax';
import type { LiveArgs } from './schema';
import type { LiveAuthor } from './run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { refuseCalls } from '../live/explain';
import { parseLive } from '../live/declare';
import { placeTool } from '../live/own';

export const isLiveOn = (config: AppConfig | undefined): boolean =>
  config?.[EXHIBITS_CONFIG_KEY]?.live?.enabled === true;

/** Where a page can name a call. */
const CODE = /\.(?:html?|[cm]?[jt]sx?|json)$/i;
/** More than this is not read again only for a hint. */
const MAX_READ_BYTES = 2 * 1024 * 1024;

/** The calls as a model gives and gets them: lists, because some providers know no free keys. */
export const describeCalls = ({ calls }: TArtifactLive): LiveArgs =>
  Object.entries(calls).map(([name, { params, ...call }]) => ({
    name,
    ...call,
    params: Object.entries(params).map(([key, param]) => ({ name: key, ...param })),
  }));

/** Short enough for a card, which shows the person what the page may read. */
export const listCalls = ({ calls }: TArtifactLive): [server: string, tool: string][] => [
  ...new Map(
    Object.values(calls).map(({ server, tool }): [string, [string, string]] => [
      JSON.stringify([server, tool]),
      [server, tool],
    ]),
  ).values(),
];

function findTwice(names: readonly string[]): string | undefined {
  return names.find((name, index) => names.indexOf(name) !== index);
}

/** Checks calls with the access of the person and of the agent. */
export const reviewCalls = (
  { session, agent, origin, review }: LiveAuthor,
  live: TArtifactLive,
  version: { kept?: TArtifactLive; artifactId?: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<ArtifactOutcome<TArtifactLive>> =>
  review(session, { live, agent, origin, ...version }, signal);

/** Reads what a model has written, and checks it with the access of the person and of the agent. */
export async function declareCalls(
  author: LiveAuthor,
  given: LiveArgs,
  version: { kept?: TArtifactLive; artifactId?: string },
  signal?: AbortSignal,
): Promise<ArtifactOutcome<TArtifactLive>> {
  const { agent, registry } = author;
  const faults: string[] = [];
  const twice = findTwice(given.map(({ name }) => name));
  if (twice !== undefined) {
    faults.push(`live: "${twice}" is there twice.`);
  }
  const calls = given.map(({ name, server, tool, params = [], ...call }) => {
    const place = server === undefined ? placeTool(tool, agent, registry) : { server, tool };
    if (!place) {
      faults.push(
        `live.calls.${name}: "${tool}" is not a tool of an MCP server that you have. Give the full name under which you call it.`,
      );
    }
    const doubled = findTwice(params.map((param) => param.name));
    if (doubled !== undefined) {
      faults.push(`live.calls.${name}.params: "${doubled}" is there twice.`);
    }
    const named = params.map(({ name: key, ...param }) => [key, param]);
    return [name, { ...call, ...place, params: Object.fromEntries(named) }];
  });
  if (faults.length > 0) {
    return refuseCalls(faults);
  }
  const parsed: { ok: true; value: TArtifactLive } | ArtifactFailed = parseLive({
    calls: Object.fromEntries(calls),
  });
  return parsed.ok ? reviewCalls(author, parsed.value, version, signal) : parsed;
}

/**
 * The declared calls that no file of the version names. Only a hint: a page can put a name
 * together, so nothing depends on it, and it is left out when the files cannot be read.
 */
export async function findUnused(
  { live, files }: Pick<TArtifactVersion, 'live' | 'files'>,
  written: readonly DraftFile[],
  read: ((paths: readonly string[]) => Promise<Map<string, Buffer>>) | undefined,
  logger: { error: (...args: unknown[]) => void },
): Promise<string[]> {
  const without = (names: readonly string[], text: string): string[] =>
    names.filter((name) => !new RegExp(`\\b${name}\\b`).test(text));
  let unused = Object.keys(live?.calls ?? {});
  for (const { path, content } of written) {
    if (CODE.test(path)) {
      unused = without(unused, content);
    }
  }
  const known = new Set(written.map(({ path }) => path));
  const others = files.filter(({ path }) => CODE.test(path) && !known.has(path));
  if (unused.length === 0 || others.length === 0) {
    return unused;
  }
  if (!read || others.reduce((total, { size }) => total + size, 0) > MAX_READ_BYTES) {
    return [];
  }
  try {
    for (const content of (await read(others.map(({ path }) => path))).values()) {
      unused = without(unused, content.toString('utf8'));
    }
    return unused;
  } catch (error) {
    logger.error('[exhibit] Unused calls could not be looked for', getSafeErrorMetadata(error));
    return [];
  }
}

export const describeUnused = (names: readonly string[]): string =>
  `${names.map((name) => `"${name}"`).join(', ')} ${names.length > 1 ? 'are' : 'is'} declared, but no file of this version mentions ${names.length > 1 ? 'them' : 'it'}. Remove what the page does not use from live, so that people are not asked about it.`;
