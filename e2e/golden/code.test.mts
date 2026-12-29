import test from 'node:test';
import { Code } from './code.mts';

test(
  'a code service that a signal has ended can be stopped again',
  { timeout: 10_000 },
  async () => {
    const code = new Code();
    await code.start();
    /* The first stop ends it with a signal, so it has no exit code. */
    await code.stop();
    await code.stop();
  },
);
