import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot } from './lint.helpers';

/**
 * A chat project, an agent and a schedule keep the uploads they reference for as long as they live,
 * the way a permanent chat does: a project that lists an upload, an agent whose tool resources name
 * one (on create, update, a resource upload or a revert) and a schedule that attaches one move the
 * upload's deadline into its mark as the reference is saved. The uploads made for an agent and
 * other owners' uploads keep following their own rules, a project attach that cannot hold lists
 * nothing, and an agent saved after the sweep read an upload still keeps it.
 *
 * The mock harness has no way to expire a file behind its own TTL or to race the sweep, so each
 * scenario is read from one run of the database spec that exercises the real persistence methods
 * and claim against MongoDB. The spec tags the tests that carry a scenario with the same
 * `@scenario:` id this file does.
 */

type JestAssertion = { fullName: string; status: string };
type JestReport = { testResults: { assertionResults: JestAssertion[] }[] };

const JEST = resolve(repoRoot, 'node_modules/.bin/jest');
const SPECS = [
  { workspace: 'packages/data-schemas', spec: 'src/methods/fileHolds.holders.spec.ts' },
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

test.describe('uploads held by projects, agents and schedules', () => {
  test.beforeEach(() => {
    inOneProject();
    test.setTimeout(240_000);
  });

  test('a project that lists an upload keeps it for as long as the project lives @scenario:project-attached-upload-is-held', () => {
    expectPassed('project-attached-upload-is-held');
  });

  test('a project attach whose hold cannot settle lists nothing @scenario:project-attach-that-cannot-hold-lists-nothing', () => {
    expectPassed('project-attach-that-cannot-hold-lists-nothing');
  });

  test('an agent that references an upload keeps it through create, update, a resource upload and a revert @scenario:agent-resource-reference-holds-the-upload', () => {
    expectPassed('agent-resource-reference-holds-the-upload');
  });

  test('the uploads made for an agent and other owners uploads keep their own rules @scenario:agent-own-uploads-keep-their-retention', () => {
    expectPassed('agent-own-uploads-keep-their-retention');
  });

  test('an agent saved after the sweep read an upload keeps it @scenario:agent-saved-between-snapshot-and-claim-keeps-the-upload', () => {
    expectPassed('agent-saved-between-snapshot-and-claim-keeps-the-upload');
  });

  test('a schedule that attaches an upload keeps it for as long as the schedule lives @scenario:schedule-attachment-holds-the-upload', () => {
    expectPassed('schedule-attachment-holds-the-upload');
  });
});
