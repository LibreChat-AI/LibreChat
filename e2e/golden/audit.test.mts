import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatCases } from './cases.mts';
import { setup } from './harness.mts';

/**
 * With decisions on tool calls recorded in the audit log, a run does what it does without. Each
 * decision that took effect leaves one entry: also when two came at once.
 */
const harness = setup({ audited: true });

chatCases(harness, { names: ['approval-approve', 'approval-reject', 'approval-race'] });

test('each decision that took effect is in the audit log', async () => {
  const log = harness.store.db.collection('auditlogs');
  const find = () => log.find({ category: 'approval' }).sort({ seq: 1 }).toArray();
  /* The run does not wait for its entry. */
  const deadline = Date.now() + 10_000;
  let entries = await find();
  while (entries.length < 3 && Date.now() < deadline) {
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
    ['tool_call.approved', 'tool_call.rejected', 'tool_call.approved'].map((action) => ({
      action,
      outcome: 'success',
      actor: harness.owner.id,
      tool: 'guarded_mcp_plain',
      source: 'web',
    })),
  );
});
