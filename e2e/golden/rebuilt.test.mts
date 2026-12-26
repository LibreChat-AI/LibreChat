import { eitherFirst, settle } from './redis.mts';
import { chatCases } from './cases.mts';
import { setup } from './harness.mts';

/**
 * A server under load can lose the running answer it keeps in memory, and then reads it back from
 * Redis. Here it always does. A chat that waited for a decision goes on as if nothing was lost.
 */
const harness = setup({ redis: true, forgets: true });

chatCases(harness, {
  names: ['approval-approve', 'approval-reject', 'approval-again', 'question'],
  settle: (value) => eitherFirst(settle(value)),
});
