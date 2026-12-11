import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadOperatorEvidence } from './remote-agents.mjs';
import { createEvidence } from './telemetry-evidence.example.mjs';

test('loads only operator callbacks and keeps a missing evidence module unverified', async () => {
  assert.deepEqual(await loadOperatorEvidence(), {});
  const dir = await mkdtemp(join(tmpdir(), 'acceptance-module-'));
  try {
    const path = join(dir, 'operator.mjs');
    await writeFile(
      path,
      "export const createEvidence=()=>({readUsage:async()=>({input:7,output:2}),key:'ignore'});",
    );
    const callbacks = await loadOperatorEvidence(path);
    assert.deepEqual(Object.keys(callbacks), ['readUsage']);
    assert.deepEqual(await callbacks.readUsage('chat', 'id'), { input: 7, output: 2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifies owner, surface, run and tool effects against an operator telemetry export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acceptance-telemetry-'));
  try {
    const path = join(dir, 'events.json');
    const events = [{ owner: 'other', surface: 'chat', id: 'request', settled: true, charges: [] }];
    const evidence = createEvidence({
      AGENT_ACCEPTANCE_OWNER: 'owner',
      AGENT_ACCEPTANCE_TELEMETRY: path,
      AGENT_ACCEPTANCE_RECOVERY_PROMPT: '{mode} {marker}',
      AGENT_ACCEPTANCE_RECOVERY_PROOF: 'tool answered',
    });
    const suite = await evidence.recoveryFixture('chat', 'cancelled');
    const marker = suite.prompt.split(' ')[1];
    const charges = [
      { id: 'a', tokenType: 'prompt', rawAmount: -7 },
      { id: 'b', tokenType: 'completion', rawAmount: -2 },
    ];
    const own = {
      owner: 'owner',
      surface: 'chat',
      id: 'request',
      marker,
      started: true,
      settled: false,
      tools: 1,
      charges,
    };
    events.push(own);
    await writeFile(path, JSON.stringify(events));
    await suite.waitForActive();
    assert.ok(await evidence.waitForBackgroundStart('chat', marker, 'request'));
    own.settled = true;
    own.cancelled = true;
    await writeFile(path, JSON.stringify(events));
    assert.ok(await evidence.verifyCancellation('chat', marker));
    assert.deepEqual(await evidence.readUsage('chat', 'request'), { input: 7, output: 2 });
    assert.deepEqual(await suite.inspect('request'), { tools: 1, cancelled: true, charges });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
