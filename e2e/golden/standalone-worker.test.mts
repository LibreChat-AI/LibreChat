import { setup, UPDATE } from './harness.mts';
import { workerCases } from './worker.mts';

/** `worker.test.mts` on a MongoDB without transactions; see `standalone.test.mts`. */
if (!UPDATE) workerCases(setup({ limited: true, filtered: true }), { compareOnly: true });
