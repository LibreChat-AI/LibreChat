/* Run from the repo root after the API build: node --expose-gc packages/api/src/mcp/__fixtures__/fence-retention.cjs */
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { MemorySaver } = require('@langchain/langgraph');
const {
  createMCPOAuthCredentialsChanging,
  prepareMCPAuthorizationMutation,
} = require('@librechat/api');

const bytes = 4 * 1024 * 1024;
const scope = { userId: 'fixture', serverName: 'fixture' };
const deps = { invalidateRecoveryGeneration: async () => 'fixture-generation' };
const manager = { clearCatalogRecoveryState() {} };

function invoke(connection, config, detached) {
  // A request-only sibling closure (the OAuth prompt in MCP.js) makes config a V8 context slot.
  const prompt = () => config.metadata;
  assert.equal(prompt(), true);
  const change = detached
    ? createMCPOAuthCredentialsChanging(manager, deps)
    : (scope) => prepareMCPAuthorizationMutation(scope, deps);
  connection.on('credentialsChanging', change);
}

async function request(connection, detached) {
  const saver = new MemorySaver();
  await saver.putWrites(
    { configurable: { thread_id: 'fixture', checkpoint_id: 'fixture', checkpoint_ns: '' } },
    [['fixture', new Uint8Array(bytes).fill(31)]],
    'fixture',
  );
  invoke(connection, { metadata: true, configurable: { __pregel_checkpointer: saver } }, detached);
  return new WeakRef(saver);
}

async function collect() {
  for (let i = 0; i < 8; i++) {
    await nextTurn();
    global.gc();
  }
}

async function main() {
  assert.equal(typeof global.gc, 'function');
  for (const detached of [false, true]) {
    const connection = new EventEmitter();
    await collect();
    const before = process.memoryUsage().arrayBuffers;
    const saver = await request(connection, detached);
    await collect();
    const reachable = saver.deref() != null;
    const retainedBytes = process.memoryUsage().arrayBuffers - before;
    assert.equal(reachable, !detached);
    assert.equal(retainedBytes, detached ? 0 : bytes);
    const [change] = connection.listeners('credentialsChanging');
    assert.equal(await (await change(scope))(), 'fixture-generation');
    console.log(JSON.stringify({ detached, reachable, retainedBytes }));
    connection.removeAllListeners();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
