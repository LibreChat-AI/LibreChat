import { CodeUploadRecoveryError } from '@librechat/data-schemas';
import type { CodeUploadRecoveryResult } from '@librechat/data-schemas';
import { CODE_UPLOAD_RECOVERY_USAGE, runCodeUploadRecoveryCommand } from './codeUploadRecovery';

function makeResult(overrides: Partial<CodeUploadRecoveryResult> = {}): CodeUploadRecoveryResult {
  return {
    dryRun: true,
    tenantScope: 'all',
    matchedFiles: 0,
    totalClaims: 0,
    resolvedFiles: 0,
    releasedClaims: 0,
    skipped: 0,
    skippedChanged: 0,
    skippedMalformed: 0,
    skippedUnclassified: 0,
    skippedSearch: 0,
    byClassification: { code: 0, unclassified: 0, search: 0 },
    tenants: [],
    tenantsTruncated: false,
    records: [],
    recordsTruncated: false,
    ...overrides,
  };
}

function createDeps(recover = jest.fn(async () => makeResult())) {
  return {
    connect: jest.fn(async () => undefined),
    disconnect: jest.fn(async () => undefined),
    recover,
    write: jest.fn(),
    writeError: jest.fn(),
  };
}

describe('runCodeUploadRecoveryCommand', () => {
  it('prints usage for --help and rejects invalid arguments before connecting', async () => {
    const deps = createDeps();
    expect(await runCodeUploadRecoveryCommand(['--help'], deps)).toBe(0);
    expect(deps.write).toHaveBeenCalledWith(CODE_UPLOAD_RECOVERY_USAGE);
    expect(CODE_UPLOAD_RECOVERY_USAGE).toContain('restart every writer process');
    expect(deps.connect).not.toHaveBeenCalled();

    for (const badArgs of [
      ['--apply'],
      ['--apply', '--dry-run', '--writers-paused'],
      ['--tenant', 'acme', '--no-tenant'],
      ['--tenant', 'a', '--tenant', 'b'],
      ['--user', 'bad-id'],
      ['--batch-size', '0'],
      ['--limit', '10001'],
      ['--unknown'],
    ]) {
      const badDeps = createDeps();
      expect(await runCodeUploadRecoveryCommand(badArgs, badDeps)).toBe(2);
      expect(badDeps.connect).not.toHaveBeenCalled();
      expect(badDeps.writeError).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
    }
  });

  it('reports sanitized partial progress on CodeUploadRecoveryError without exposing driver errors', async () => {
    const partial = makeResult({
      dryRun: false,
      matchedFiles: 2,
      resolvedFiles: 1,
      releasedClaims: 1,
    });
    const deps = createDeps(
      jest.fn(async () => {
        throw new CodeUploadRecoveryError(
          'mid-run failure',
          partial,
          new Error('mongodb://secret:pass@host/db'),
        );
      }),
    );

    expect(await runCodeUploadRecoveryCommand(['--apply', '--writers-paused'], deps)).toBe(1);
    expect(deps.disconnect).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(deps.write.mock.calls[0][0] as string);
    expect(printed).toMatchObject({ partialResult: { resolvedFiles: 1, releasedClaims: 1 } });
    expect(deps.writeError.mock.calls[0][0]).not.toContain('mongodb://');
  });

  it('returns exit 2 when apply encounters skippedChanged or skippedMalformed and exit 1 on disconnect failure', async () => {
    const changedDeps = createDeps(
      jest.fn(async () => makeResult({ dryRun: false, skipped: 1, skippedChanged: 1 })),
    );
    expect(await runCodeUploadRecoveryCommand(['--apply', '--writers-paused'], changedDeps)).toBe(
      2,
    );

    const disconnectDeps = createDeps();
    disconnectDeps.disconnect.mockRejectedValueOnce(new Error('socket close failed'));
    expect(await runCodeUploadRecoveryCommand(['--dry-run'], disconnectDeps)).toBe(1);
    expect(disconnectDeps.writeError.mock.calls[0][0]).toContain('disconnecting from MongoDB');
  });
});
