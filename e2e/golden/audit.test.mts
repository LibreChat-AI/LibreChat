import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundCases } from './background.mts';
import { chatCases } from './cases.mts';
import { setup } from './harness.mts';

/**
 * With decisions on tool calls recorded in the audit log, a run does what it does without. Each
 * decision that took effect leaves one entry: also when two came at once.
 */
const harness = setup({ audited: true, replicated: true });

chatCases(harness, { names: ['approval-approve', 'approval-reject', 'approval-race'] });
backgroundCases(harness, { compareOnly: true });

/** In the order of the cases. The last two are cancelled after the approval, and resumed to look at its connections. */
const DECISIONS = [
  ['web', 'approved'],
  ['web', 'rejected'],
  ['web', 'approved'],
  ['background', 'approved'],
  ['background', 'rejected'],
  ['background', 'approved'],
  ['background', 'approved'],
  ['background', 'approved'],
];

test('each decision that took effect is in the audit log', async () => {
  const log = harness.store.db.collection('auditlogs');
  const find = () => log.find({ category: 'approval' }).sort({ seq: 1 }).toArray();
  /* The run does not wait for its entry. */
  const deadline = Date.now() + 10_000;
  let entries = await find();
  while (entries.length < DECISIONS.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    entries = await find();
  }
  assert.deepEqual(
    entries.map(({ action, outcome, actor, target, metadata }) => ({
      action,
      outcome,
      actor: actor.id,
      tool: target.name,
      source: metadata.source,
    })),
    DECISIONS.map(([source, decision]) => ({
      action: `tool_call.${decision}`,
      outcome: 'success',
      actor: harness.owner.id,
      tool: 'guarded_mcp_plain',
      source,
    })),
  );
});
