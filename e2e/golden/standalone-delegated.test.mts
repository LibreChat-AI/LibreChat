import { setup, UPDATE } from './harness.mts';
import { delegatedCases } from './delegated.mts';

/** `delegated.test.mts` on a MongoDB without transactions; see `standalone.test.mts`. */
if (!UPDATE) delegatedCases(setup({ delegated: true }), { compareOnly: true });
