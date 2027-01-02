import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

export interface Shard {
  index: number;
  total: number;
}

const DEFAULT_WEIGHT = 5;

/**
 * Relative runtime weights for deterministic LPT shard balancing across golden suites.
 * Unlisted files default to DEFAULT_WEIGHT so newly added tests balance automatically.
 */
export const GOLDEN_WEIGHTS: Readonly<Record<string, number>> = {
  'away.test.mts': 145,
  'entries.test.mts': 90,
  'limits.test.mts': 85,
  'boundary.test.mts': 85,
  'worker.test.mts': 75,
  'api.test.mts': 65,
  'redis.test.mts': 60,
  'chat.test.mts': 55,
  'commands.test.mts': 90,
  'host.test.mts': 50,
  'lost.test.mts': 50,
  'unstarted.test.mts': 95,
  'standalone-worker.test.mts': 45,
  'stored.test.mts': 45,
  'unattended.test.mts': 40,
  'audit.test.mts': 35,
  'events.test.mts': 35,
  'background.test.mts': 30,
  'standalone.test.mts': 30,
  'signin.test.mts': 30,
  'files.test.mts': 25,
  'actions.test.mts': 25,
  'scope.test.mts': 20,
  'rebuilt.test.mts': 20,
  'program.test.mts': 20,
  'service.test.mts': 25,
  'schedules.test.mts': 18,
  'renewal.test.mts': 18,
  'exhibit.test.mts': 15,
  'reach.test.mts': 15,
  'reported.test.mts': 15,
  'redacted.test.mts': 18,
  'submitted.test.mts': 25,
  'guards.test.mts': 8,
  'portable.test.mts': 25,
  'rare.test.mts': 15,
  'placeholder.test.mts': 8,
  'retry.test.mts': 15,
  'sessions.test.mts': 15,
  'a2a.test.mts': 12,
  'asked.test.mts': 12,
  'followed.test.mts': 12,
  'capped.test.mts': 12,
  'expiry.test.mts': 12,
  'hooks.test.mts': 10,
  'teams.test.mts': 10,
  'memories.test.mts': 10,
  'offered.test.mts': 10,
  'delegated.test.mts': 10,
  'standalone-delegated.test.mts': 10,
  'ban.test.mts': 10,
  'personal.test.mts': 25,
  'reapproval.test.mts': 10,
  'search.test.mts': 12,
  'dates.test.mts': 6,
  'remembered.test.mts': 12,
  'sent.test.mts': 8,
  'failed.test.mts': 8,
  'slack.test.mts': 8,
  'repeat.test.mts': 5,
  'picked.test.mts': 8,
  'continued.test.mts': 8,
  'kept.test.mts': 5,
  'reasoned.test.mts': 5,
  'forged.test.mts': 6,
  'port.test.mts': 4,
  'known.test.mts': 1,
  'metered.test.mts': 8,
  'approved.test.mts': 6,
  'automations.test.mts': 22,
  'rule.test.mts': 1,
  'seats.test.mts': 1,
  'shard.test.mts': 1,
};

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseShard(spec: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  if (!match) {
    throw new Error(`Invalid --shard value "${spec}": expected "<index>/<total>" (1-based)`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid --shard value "${spec}": total must be a positive integer`);
  }
  if (index < 1 || index > total) {
    throw new Error(`Invalid --shard value "${spec}": index must be between 1 and ${total}`);
  }
  return { index, total };
}

export function parseArgs(argv: readonly string[]): { shard: Shard | null; args: string[] } {
  let shard: Shard | null = null;
  const args: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      args.push(...argv.slice(i));
      break;
    }
    if (arg === '--shard') {
      if (shard !== null) {
        throw new Error('Duplicate --shard argument');
      }
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --shard (expected "<index>/<total>")');
      }
      shard = parseShard(next);
      i++;
      continue;
    }
    if (arg.startsWith('--shard=')) {
      if (shard !== null) {
        throw new Error('Duplicate --shard argument');
      }
      shard = parseShard(arg.slice('--shard='.length));
      continue;
    }
    args.push(arg);
  }

  return { shard, args };
}

export function discoverTests(dir: string = import.meta.dirname): string[] {
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mts'))
    .map((entry) => entry.name)
    .sort(compareNames);

  if (files.length === 0) {
    throw new Error(`No golden test files found in ${dir}`);
  }
  return files;
}

export function partitionTests(
  files: readonly string[],
  shard: Shard,
  weights: Readonly<Record<string, number>> = GOLDEN_WEIGHTS,
): string[] {
  const { index, total } = shard;
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid shard total ${total}: must be a positive integer`);
  }
  if (!Number.isSafeInteger(index) || index < 1 || index > total) {
    throw new Error(`Invalid shard index ${index}: must be between 1 and ${total}`);
  }
  if (files.length === 0) {
    throw new Error('Cannot partition an empty test list');
  }
  if (total > files.length) {
    throw new Error(`Shard total (${total}) exceeds discovered test count (${files.length})`);
  }

  const ordered = [...files].sort((a, b) => {
    const diff = (weights[b] ?? DEFAULT_WEIGHT) - (weights[a] ?? DEFAULT_WEIGHT);
    return diff !== 0 ? diff : compareNames(a, b);
  });

  const loads = Array.from({ length: total }, () => 0);
  const buckets = Array.from({ length: total }, (): string[] => []);

  for (const file of ordered) {
    let target = 0;
    for (let i = 1; i < total; i++) {
      if (loads[i] < loads[target]) {
        target = i;
      }
    }
    buckets[target].push(file);
    loads[target] += weights[file] ?? DEFAULT_WEIGHT;
  }

  return buckets[index - 1].sort(compareNames);
}

function main(): void {
  const { shard, args } = parseArgs(process.argv.slice(2));
  const update = process.env.GOLDEN_UPDATE === 'true';
  if (shard && update) {
    throw new Error('Cannot combine --shard with GOLDEN_UPDATE=true');
  }

  // In update mode, fixture readers have to follow the files that rewrite their recordings.
  const concurrency = update ? 1 : 2;
  const targets = shard
    ? partitionTests(discoverTests(), shard).map((file) => `e2e/golden/${file}`)
    : ['e2e/golden/*.test.mts'];

  const { error, signal, status } = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-isolation=process',
      `--import=${pathToFileURL(path.join(import.meta.dirname, 'ending.mts'))}`,
      `--test-concurrency=${concurrency}`,
      ...targets,
      ...args,
    ],
    { stdio: 'inherit' },
  );

  if (error) throw error;
  if (signal) console.error(`Golden tests stopped by ${signal}`);
  process.exitCode = status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
