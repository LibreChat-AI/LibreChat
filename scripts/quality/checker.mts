import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { CheckStatus } from '@stryker-mutator/api/check';
import { commonTokens, declareClassPlugin, PluginKind, tokens } from '@stryker-mutator/api/plugin';

import type { Mutant, StrykerOptions } from '@stryker-mutator/api/core';
import type { Checker, CheckResult } from '@stryker-mutator/api/check';
import type { MutationReport } from './merge.mts';
import type { ShardPlan } from './shards.mts';

import { mutantKey } from './shards.mts';

export const CHECKER_NAME = 'quality-shard';
export const FOREIGN_REASON = 'Planned for another mutation shard';

/** Written next to a shard's reports: the project root mutant files are relative to, and every
 * mutant key another shard tests or a sample left out. */
export interface Assignment {
  root: string;
  foreign: string[];
}

export function assignment(plan: ShardPlan, index: number, root: string): Assignment {
  return {
    root,
    foreign: [
      ...plan.shards.filter((shard) => shard.index !== index).flatMap((shard) => shard.expected),
      ...(plan.sample?.skipped ?? []),
    ],
  };
}

/** The shard's assignment, when the run is sharded. */
export function readAssignment(output: string): { root: string; foreign: Set<string> } | undefined {
  let raw: string;
  try {
    raw = readFileSync(`${output}/assignment.json`, 'utf8');
  } catch {
    return undefined;
  }
  const { root, foreign }: Assignment = JSON.parse(raw);
  return { root, foreign: new Set(foreign) };
}

/** A planned mutant's key; Stryker's planned positions are zero-based, report keys one-based. */
export function plannedKey(
  root: string,
  mutant: Pick<Mutant, 'fileName' | 'location' | 'mutatorName' | 'replacement'>,
): string {
  const { start, end } = mutant.location;
  return mutantKey(relative(root, mutant.fileName).replaceAll('\\', '/'), {
    ...mutant,
    location: {
      start: { line: start.line + 1, column: start.column + 1 },
      end: { line: end.line + 1, column: end.column + 1 },
    },
  });
}

/** Removes the mutants another shard tested from a shard's JSON report. */
export function dropForeign(report: MutationReport, foreign: Set<string>): MutationReport {
  for (const [file, entry] of Object.entries(report.files)) {
    entry.mutants = entry.mutants.filter(
      (mutant) => !foreign.has(mutantKey(file, { ...mutant, replacement: mutant.replacement! })),
    );
  }
  return report;
}

/** Skips the mutants another shard tests, and those a sampled run left out. A shard generates
 * every mutant in its ranges, and a range too large for one shard is planned across several. A
 * mutant no shard planned and no sample skipped still runs, so the shard's plan check reports it. */
export class ShardChecker implements Checker {
  static inject = tokens(commonTokens.options);

  private readonly assigned: ReturnType<typeof readAssignment>;

  constructor(options: Pick<StrykerOptions, 'jsonReporter'>) {
    this.assigned = readAssignment(dirname(options.jsonReporter.fileName));
  }

  async init(): Promise<void> {}

  async check(mutants: Mutant[]): Promise<Record<string, CheckResult>> {
    const assigned = this.assigned;
    return Object.fromEntries(
      mutants.map((mutant): [string, CheckResult] => [
        mutant.id,
        assigned?.foreign.has(plannedKey(assigned.root, mutant))
          ? { status: CheckStatus.CompileError, reason: FOREIGN_REASON }
          : { status: CheckStatus.Passed },
      ]),
    );
  }
}

export const strykerPlugins = [declareClassPlugin(PluginKind.Checker, CHECKER_NAME, ShardChecker)];
