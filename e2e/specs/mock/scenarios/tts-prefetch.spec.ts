import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { inOneProject, repoRoot } from './lint.helpers';

/**
 * Chunked manual read-aloud prefetches upcoming chunks within a bounded concurrency window while
 * streaming earlier audio in order, cancels remaining prefetches when the listener leaves or a
 * chunk fails, and exposes `speech.tts.prefetchChunks` in config without enabling external TTS on
 * its own.
 *
 * The mock harness configures no speech provider, so the verdicts come from one run of the real
 * service specs (Express + real `TTSService` + real axios + local HTTP TTS provider) and the
 * `packages/api` and `packages/data-provider` unit suites.
 */

type JestAssertion = { fullName: string; status: string };
type JestReport = { testResults: { assertionResults: JestAssertion[] }[] };

const JEST = resolve(repoRoot, 'node_modules/.bin/jest');
const SERVICE = 'TTSService speech for a listener';

const reports = new Map<string, JestAssertion[]>();

function results(workspace: string, specs: string[]): JestAssertion[] {
  const cached = reports.get(workspace);
  if (cached) {
    return cached;
  }
  const result = spawnSync(JEST, [...specs, '--json', '--maxWorkers=1'], {
    cwd: resolve(repoRoot, workspace),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
  });
  const stdout = result.stdout ?? '';
  const output = `${stdout}${result.stderr ?? ''}`;
  if (result.error || result.status !== 0) {
    throw new Error(`jest did not pass (${result.error?.message ?? result.status}):\n${output}`);
  }
  const start = stdout.indexOf('{');
  if (start === -1) {
    throw new Error(`jest printed no JSON report:\n${output}`);
  }
  const parsed = JSON.parse(stdout.slice(start)) as JestReport;
  const assertions = parsed.testResults.flatMap((file) => file.assertionResults);
  reports.set(workspace, assertions);
  return assertions;
}

const expectPassed = (assertions: JestAssertion[], fullName: string) => {
  const assertion = assertions.find((entry) => entry.fullName === fullName);
  expect(assertion, `no spec named "${fullName}"`).toBeDefined();
  expect(assertion?.status).toBe('passed');
};

const apiResults = () =>
  results('api', [
    'server/services/Files/Audio/TTSService.disconnect.spec.js',
    'server/services/Files/Audio/TTSService.spec.js',
    'server/services/Files/Audio/getCustomConfigSpeech.spec.js',
  ]);

const pkgApiResults = () =>
  results('packages/api', [
    'src/files/speech.spec.ts',
    'src/utils/streams.spec.ts',
    'src/utils/timeouts.spec.ts',
  ]);

const dataProviderResults = () => results('packages/data-provider', ['src/config.spec.ts']);

test.describe('read-aloud chunk prefetch', () => {
  test.beforeEach(() => {
    inOneProject();
    test.setTimeout(540_000);
  });

  test('chunked read-aloud prefetches within the concurrency window and writes audio in order @scenario:read-aloud-prefetches-chunks-in-order', () => {
    expectPassed(
      apiResults(),
      `${SERVICE} prefetches chunked read-aloud up to prefetchChunks and streams audio in chunk order`,
    );
    expectPassed(
      apiResults(),
      'TTSService read aloud prefetch requests the next chunks before writing the current one, and writes them in order',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks bounds concurrency to prefetchChunks and streams audio in chunk order even when later chunks finish first',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks defaults concurrency to DEFAULT_TTS_PREFETCH_CHUNKS (serial) when omitted',
    );
  });

  test('speech.tts.prefetchChunks validates bounds, preserves serial default, and does not enable external TTS alone @scenario:read-aloud-prefetch-config-and-serial-mode', () => {
    for (const value of [1, 4, 32]) {
      expectPassed(
        dataProviderResults(),
        `speech.tts.prefetchChunks preserves a prefetch concurrency of ${value}`,
      );
    }
    for (const value of [0, -1, 1.5, 33]) {
      expectPassed(
        dataProviderResults(),
        `speech.tts.prefetchChunks rejects an invalid prefetch concurrency of ${value}`,
      );
    }
    expectPassed(
      apiResults(),
      'TTSService read aloud prefetch preserves serial synthesis by default when speech.tts.prefetchChunks is omitted',
    );
    expectPassed(
      apiResults(),
      'getCustomConfigSpeech does not enable an external engine when only prefetchChunks is set',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks runs strictly serially when prefetchChunks is 1',
    );
    expectPassed(
      pkgApiResults(),
      'getPublicTTSSettings does not enable external TTS when only prefetchChunks is configured without a provider',
    );
  });

  test('disconnecting cancels all in-flight prefetched read-aloud requests cleanly @scenario:read-aloud-prefetch-cancels-on-disconnect', () => {
    expectPassed(
      apiResults(),
      `${SERVICE} cancels all in-flight prefetched read-aloud requests when the listener leaves mid-stream`,
    );
    expectPassed(
      apiResults(),
      `${SERVICE} asks for no speech for a listener who left before read-aloud of a long text read in chunks started`,
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks makes no provider requests when the client already left before start',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks aborts all prefetched requests with the disconnect signal when the client leaves mid-stream',
    );
  });

  test('chunk failure or buffered stream error cancels remaining prefetches and cleans up @scenario:read-aloud-prefetch-cancels-on-failure', () => {
    expectPassed(
      apiResults(),
      `${SERVICE} cancels in-flight prefetched requests without extra errors when the first chunk fails`,
    );
    expectPassed(
      apiResults(),
      'TTSService chunked speech deadlines gives each chunk its own deadline and destroys a started response when a later chunk fails',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks cancels prefetched requests and destroys buffered streams when the first chunk fails',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks captures a buffered stream error without crashing and stops launching later chunks',
    );
    expectPassed(
      pkgApiResults(),
      'streamSpeechChunks surfaces a premature close on a buffered stream instead of hanging',
    );
    expectPassed(
      pkgApiResults(),
      'isClientDisconnect with a provider request recognizes a canceled prefetch separately from a client disconnect and logs it at debug level',
    );
    expectPassed(
      pkgApiResults(),
      'createSpeechBudget combines a per-request signal with the shared disconnect signal',
    );
  });
});
