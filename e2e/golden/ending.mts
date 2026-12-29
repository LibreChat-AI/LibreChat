import path from 'node:path';
import { after } from 'node:test';

const LIMIT_MS = Number(process.env.GOLDEN_END_MS ?? 60_000);

/**
 * Loaded into every test file by `run.mts`. Whatever a file leaves open keeps its process alive,
 * and the job would wait for it without a word until its own limit. The file fails here instead,
 * with its name and what is open. The timer alone does not keep the process alive.
 */
if (process.env.NODE_TEST_CONTEXT) {
  after(() => {
    setTimeout(() => {
      const open = process.getActiveResourcesInfo().join(', ');
      const file = path.basename(process.argv[1]);
      console.error(`${file} did not end after its last test. Still open: ${open}`);
      process.exit(1);
    }, LIMIT_MS).unref();
  });
}
