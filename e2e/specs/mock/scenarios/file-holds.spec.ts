import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot } from './lint.helpers';

/**
 * A holder that references an upload makes it safe before the reference is written: one that never
 * ends moves the upload's deadline into a mark and clears it, one that ends only raises a deadline
 * or a mark, and neither touches another owner's file or an agent's own upload. The expiry sweep's
 * deletion claim and a hold are one compare-and-set on the same document, so exactly one of them
 * wins whichever lands first, and a mark keeps its file from an expiry claim and from the dating a
 * chat conversion does.
 *
 * The mock harness has no way to hold or expire a file behind its own TTL, so each scenario is read
 * from one run of the database specs that exercise the real hold, claim and conversion against
 * MongoDB. A spec tags the tests that carry a scenario with the same `@scenario:` id this file does.
 */

type JestAssertion = { fullName: string; status: string };
type JestReport = { testResults: { assertionResults: JestAssertion[] }[] };

const JEST = resolve(repoRoot, 'node_modules/.bin/jest');
const SPECS = [
  { workspace: 'packages/data-schemas', spec: 'src/methods/fileHolds.spec.ts' },
  { workspace: 'packages/api', spec: 'src/conversations/retention.integration.spec.ts' },
];

let report: JestAssertion[] | undefined;

/**
 * Runs each database spec once per worker and keeps every verdict. Each run is bounded on its own,
 * since a synchronous child blocks the test timeout, and a nonzero exit fails the scenario even
 * when every assertion passed, as a suite-level error does.
 */
function results(): JestAssertion[] {
  if (report) {
    return report;
  }
  report = SPECS.flatMap(({ workspace, spec }) => {
    const result = spawnSync(JEST, [spec, '--json', '--maxWorkers=1'], {
      cwd: resolve(repoRoot, workspace),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 110_000,
    });
    const stdout = result.stdout ?? '';
    const output = `${stdout}${result.stderr ?? ''}`;
    if (result.error || result.status !== 0) {
      throw new Error(
        `jest did not pass ${spec} (${result.error?.message ?? result.status}):\n${output}`,
      );
    }
    const start = stdout.indexOf('{');
    if (start === -1) {
      throw new Error(`jest printed no JSON report for ${spec}:\n${output}`);
    }
    const parsed = JSON.parse(stdout.slice(start)) as JestReport;
    return parsed.testResults.flatMap((file) => file.assertionResults);
  });
  return report;
}

const expectPassed = (id: string) => {
  const tagged = results().filter((entry) => entry.fullName.includes(`@scenario:${id}`));
  expect(tagged, `no database spec carries @scenario:${id}`).toHaveLength(1);
  expect(tagged[0].status).toBe('passed');
};

test.describe('uploads held by what references them', () => {
  test.beforeEach(() => {
    inOneProject();
    test.setTimeout(240_000);
  });

  test('a holder that never ends moves an upload deadline into the mark @scenario:permanent-hold-moves-a-deadline-into-the-mark', () => {
    expectPassed('permanent-hold-moves-a-deadline-into-the-mark');
  });

  test('a hold pushes a mark that is due soon a day out and leaves a later one alone @scenario:hold-pushes-a-due-mark-a-day-out', () => {
    expectPassed('hold-pushes-a-due-mark-a-day-out');
  });

  test('a holder that ends only raises a deadline or a mark @scenario:dated-hold-only-raises-a-deadline', () => {
    expectPassed('dated-hold-only-raises-a-deadline');
  });

  test('a hold leaves another owner upload and an agent upload alone @scenario:hold-leaves-other-owners-and-agent-uploads-alone', () => {
    expectPassed('hold-leaves-other-owners-and-agent-uploads-alone');
  });

  test('a permanent hold that loses a race with a deadline raise still protects the upload @scenario:permanent-hold-survives-a-concurrent-deadline-raise', () => {
    expectPassed('permanent-hold-survives-a-concurrent-deadline-raise');
  });

  test('a long list of uploads is held in batches @scenario:large-hold-reads-the-uploads-in-batches', () => {
    expectPassed('large-hold-reads-the-uploads-in-batches');
  });

  test('an upload that expired but was not swept yet is kept by a later hold @scenario:attach-after-expiry-before-the-sweep-keeps-the-upload', () => {
    expectPassed('attach-after-expiry-before-the-sweep-keeps-the-upload');
  });

  test('a hold that lands between the sweep snapshot and its claim keeps the upload @scenario:attach-before-claim-keeps-the-expired-upload', () => {
    expectPassed('attach-before-claim-keeps-the-expired-upload');
  });

  test('a hold that finds the deletion claim already taken leaves the file alone @scenario:claim-before-attach-leaves-the-file-alone', () => {
    expectPassed('claim-before-attach-leaves-the-file-alone');
  });

  test('an upload that carries a mark cannot be claimed for expiry @scenario:marked-upload-cannot-be-claimed-for-expiry', () => {
    expectPassed('marked-upload-cannot-be-claimed-for-expiry');
  });

  test('a chat conversion leaves an upload that a holder marked undated @scenario:conversion-leaves-a-marked-upload-alone', () => {
    expectPassed('conversion-leaves-a-marked-upload-alone');
  });
});
