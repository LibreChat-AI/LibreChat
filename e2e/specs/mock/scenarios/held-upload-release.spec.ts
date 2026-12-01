import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot } from './lint.helpers';

/**
 * An upload that an ephemeral chat shares with a permanent fork keeps no deadline while the fork
 * exists, and is dated again once no permanent chat references it, so the file sweep removes it
 * instead of leaving it behind forever. A plain library upload no converted chat ever held is
 * never dated, a permanent chat that attaches the upload while it is being dated keeps it, and a
 * holder in another tenant keeps nothing. A shared link that still serves the file holds it for as
 * long as the link lives, a permanent chat that references an upload after the release dated it,
 * before the next sweep, keeps it, a release does not look at an upload a holder has just taken
 * until its reference is saved, and a conversion does not date a file a holder took after it read
 * the holders.
 *
 * The mock harness has no way to delete a chat's rows behind its own TTL or to move the clock, so
 * each scenario is read from one run of the database specs that exercise the real conversion,
 * release and sweep against MongoDB. A spec tags the tests that carry a scenario with the same
 * `@scenario:` id this file does.
 */

type JestAssertion = { fullName: string; status: string };
type JestReport = { testResults: { assertionResults: JestAssertion[] }[] };

const JEST = resolve(repoRoot, 'node_modules/.bin/jest');
const SPECS = [
  { workspace: 'packages/data-schemas', spec: 'src/methods/retentionFiles.spec.ts' },
  { workspace: 'packages/api', spec: 'src/files/sweep.integration.spec.ts' },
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

test.describe('uploads kept by a permanent fork', () => {
  test.beforeEach(() => {
    inOneProject();
    test.setTimeout(240_000);
  });

  test('an upload shared with a permanent fork expires with the original chat once the fork is deleted @scenario:shared-upload-expires-with-original-after-fork-deleted', () => {
    expectPassed('shared-upload-expires-with-original-after-fork-deleted');
  });

  test('an upload whose original chat already expired is dated when the last fork is deleted @scenario:shared-upload-expires-after-original-and-fork-are-gone', () => {
    expectPassed('shared-upload-expires-after-original-and-fork-are-gone');
  });

  test('a library upload that no converted chat ever held is never dated @scenario:plain-library-upload-is-never-dated', () => {
    expectPassed('plain-library-upload-is-never-dated');
  });

  test('an upload stays undated while a permanent fork still references it @scenario:upload-stays-while-a-permanent-fork-exists', () => {
    expectPassed('upload-stays-while-a-permanent-fork-exists');
  });

  test('an upload that a permanent chat attaches while it is being dated stays undated @scenario:attach-during-release-keeps-the-upload', () => {
    expectPassed('attach-during-release-keeps-the-upload');
  });

  test('an upload that a dated chat attaches while it is being dated lasts as long as that chat @scenario:dated-attach-during-release-extends-the-upload', () => {
    expectPassed('dated-attach-during-release-extends-the-upload');
  });

  test('a release that fails before the holders are confirmed keeps the upload out of the sweep @scenario:release-failure-keeps-the-upload-out-of-the-sweep', () => {
    expectPassed('release-failure-keeps-the-upload-out-of-the-sweep');
  });

  test('an upload a chat project references is kept after the fork is deleted @scenario:project-attached-upload-is-kept-after-the-fork-is-deleted', () => {
    expectPassed('project-attached-upload-is-kept-after-the-fork-is-deleted');
  });

  test('an upload a permanent chat reuses in a steer is kept after the fork is deleted @scenario:steer-attached-upload-is-kept-after-the-fork-is-deleted', () => {
    expectPassed('steer-attached-upload-is-kept-after-the-fork-is-deleted');
  });

  test('a file a shared link still serves is kept for as long as the link lives @scenario:shared-link-snapshot-is-kept-after-the-fork-is-deleted', () => {
    expectPassed('shared-link-snapshot-is-kept-after-the-fork-is-deleted');
  });

  test('a conversion does not date a file a holder took after it read the holders @scenario:conversion-keeps-a-hold-taken-after-the-scan', () => {
    expectPassed('conversion-keeps-a-hold-taken-after-the-scan');
  });

  test('a release does not look at an upload a holder has just taken until its reference is saved @scenario:hold-keeps-a-due-release-off-an-upload', () => {
    expectPassed('hold-keeps-a-due-release-off-an-upload');
  });

  test('an upload a permanent chat references after the release dated it stays undated @scenario:attach-after-release-before-the-next-sweep-keeps-the-upload', () => {
    expectPassed('attach-after-release-before-the-next-sweep-keeps-the-upload');
  });

  test('an upload an agent holds as a tool resource is kept after the fork is deleted @scenario:agent-attached-upload-is-kept-after-the-fork-is-deleted', () => {
    expectPassed('agent-attached-upload-is-kept-after-the-fork-is-deleted');
  });

  test('an upload a later dated chat still references lasts as long as that chat @scenario:released-upload-lasts-for-a-later-dated-chat', () => {
    expectPassed('released-upload-lasts-for-a-later-dated-chat');
  });

  test('a permanent chat in another tenant does not keep an upload alive @scenario:release-ignores-holders-of-other-tenants', () => {
    expectPassed('release-ignores-holders-of-other-tenants');
  });

  test('a dated upload leaves with the next file sweep while one a permanent fork holds stays @scenario:released-upload-leaves-with-the-next-sweep', () => {
    expectPassed('released-upload-leaves-with-the-next-sweep');
  });
});
