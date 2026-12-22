import { spawnSync } from 'node:child_process';

// In update mode, fixture readers have to follow the files that rewrite their recordings.
const concurrency = process.env.GOLDEN_UPDATE === 'true' ? 1 : 2;
const { error, signal, status } = spawnSync(
  process.execPath,
  [
    '--test',
    '--test-isolation=process',
    `--test-concurrency=${concurrency}`,
    'e2e/golden/*.test.mts',
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit' },
);

if (error) throw error;
if (signal) console.error(`Golden tests stopped by ${signal}`);
process.exitCode = status ?? 1;
