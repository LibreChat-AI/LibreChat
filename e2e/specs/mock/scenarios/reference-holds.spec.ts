import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot } from './lint.helpers';

/**
 * A message, a conversation or a shared link that references an upload makes it safe before it is
 * saved, so a file sweep that already read the upload cannot delete it afterwards: a permanent
 * holder moves the upload's deadline into a mark, a dated one raises it, a save that loses to a
 * deletion claim keeps its reference, and a save that fails leaves the upload held. Imports and
 * forks hold what their rows reference, and a save without uploads touches no file.
 *
 * The mock harness has no way to expire a file behind its own TTL or to race the sweep, so each
 * scenario is read from one run of the database specs that exercise the real persistence methods,
 * claim and sweep against MongoDB. A spec tags the tests that carry a scenario with the same
 * `@scenario:` id this file does.
 */

type JestAssertion = { fullName: string; status: string };
type JestReport = { testResults: { assertionResults: JestAssertion[] }[] };

const JEST = resolve(repoRoot, 'node_modules/.bin/jest');
const SPECS = [
  { workspace: 'packages/data-schemas', spec: 'src/methods/fileHolds.writers.spec.ts' },
  { workspace: 'packages/api', spec: 'src/files/holds.integration.spec.ts' },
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

test.describe('uploads held by the saves that reference them', () => {
  test.beforeEach(() => {
    inOneProject();
    test.setTimeout(240_000);
  });

  test('a message that references an upload holds it for as long as the message lives @scenario:message-with-an-upload-holds-it', () => {
    expectPassed('message-with-an-upload-holds-it');
  });

  test('an upload that expired but was not swept yet is kept by the message that references it @scenario:message-attached-after-expiry-keeps-the-upload', () => {
    expectPassed('message-attached-after-expiry-keeps-the-upload');
  });

  test('a message saved between the sweep snapshot and its claim keeps the upload @scenario:message-saved-between-snapshot-and-claim-keeps-the-upload', () => {
    expectPassed('message-saved-between-snapshot-and-claim-keeps-the-upload');
  });

  test('a message saved after a deletion claim keeps its reference and leaves the file alone @scenario:message-saved-after-a-claim-leaves-the-file-alone', () => {
    expectPassed('message-saved-after-a-claim-leaves-the-file-alone');
  });

  test('a message whose save fails leaves the upload held @scenario:failed-save-leaves-the-upload-held', () => {
    expectPassed('failed-save-leaves-the-upload-held');
  });

  test('a message without uploads touches no file @scenario:message-without-uploads-holds-nothing', () => {
    expectPassed('message-without-uploads-holds-nothing');
  });

  test('a conversation that lists uploads holds them @scenario:conversation-files-are-held', () => {
    expectPassed('conversation-files-are-held');
  });

  test('an import or fork holds the uploads its rows reference @scenario:bulk-save-holds-the-copied-uploads', () => {
    expectPassed('bulk-save-holds-the-copied-uploads');
  });

  test('a batch costs the same round trips however many deadlines its rows have @scenario:bulk-hold-round-trips-do-not-grow-with-deadlines', () => {
    expectPassed('bulk-hold-round-trips-do-not-grow-with-deadlines');
  });

  test('a shared link holds the files it snapshots @scenario:shared-link-holds-its-file-snapshots', () => {
    expectPassed('shared-link-holds-its-file-snapshots');
  });

  test('the sweep keeps an upload a message references while it is deleting it @scenario:sweep-keeps-an-upload-a-message-attaches-meanwhile', () => {
    expectPassed('sweep-keeps-an-upload-a-message-attaches-meanwhile');
  });

  test('the sweep skips an upload a message referenced after it expired @scenario:sweep-skips-an-upload-a-message-attached-after-expiry', () => {
    expectPassed('sweep-skips-an-upload-a-message-attached-after-expiry');
  });
});
