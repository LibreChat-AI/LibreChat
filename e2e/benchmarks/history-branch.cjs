/** Run with paths to built baseline and candidate API CJS entries, respectively. */
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { Constants } = require('librechat-data-provider');

const scope = { user: 'fixture-user', conversationId: 'fixture-conversation' };
const depth = 8_000;
const siblings = 12_000;
const parentMessageId = `branch-${depth - 1}`;
const branch = Array.from({ length: depth }, (_, i) => ({
  messageId: `branch-${i}`,
  parentMessageId: i === 0 ? Constants.NO_PARENT : `branch-${i - 1}`,
}));
const other = Array.from({ length: siblings }, (_, i) => ({
  messageId: `sibling-${i}`,
  parentMessageId: 'branch-0',
}));
const stored = [...branch, ...other];

async function measure(api, label) {
  let probes = 0;
  let queries = 0;
  let rowsRead = 0;
  const links = [
    ...branch,
    ...other.map((row) => ({
      ...row,
      get messageId() {
        probes++;
        return row.messageId;
      },
    })),
  ];
  let linkWalks = 0;
  const times = [];
  for (let i = 0; i < 32; i++) {
    const req = {
      user: { id: scope.user },
      body: { ...scope, parentMessageId, endpointOption: {} },
    };
    const simulatedQuery = async () => {
      queries++;
      await delay(15);
    };
    probes = queries = rowsRead = 0;
    const start = performance.now();
    await api.applyRequestReasoningOverride(req, {
      endpoint: 'openAI',
      isAgent: false,
      getBranchLinks: async () => {
        await simulatedQuery();
        return i === 0 ? links : stored;
      },
    });
    const loaded = await api.loadHistoryRows({
      ...scope,
      parentMessageId,
      request: req,
      getMessages: async (filter) => {
        await simulatedQuery();
        const ids = new Set(filter.messageId?.$in);
        const rows = ids.size === 0 ? stored : stored.filter((row) => ids.has(row.messageId));
        rowsRead += rows.length;
        return rows;
      },
    });
    if (i > 0) times.push(performance.now() - start);
    assert.deepEqual(loaded, branch);
    assert.equal(queries, 2);
    if (i === 0) linkWalks = probes / (2 * siblings);
  }
  assert.equal(linkWalks, label === 'before' ? 2 : 1);
  times.sort((left, right) => left - right);
  return {
    label,
    queries,
    linkWalks,
    hydratedRows: rowsRead,
    medianMs: times[15].toFixed(2),
    p95Ms: times[29].toFixed(2),
  };
}

async function run() {
  assert.equal(process.argv.length, 4, 'Pass the baseline and candidate API CJS entry paths');
  const before = await measure(require(resolve(process.argv[2])), 'before');
  const after = await measure(require(resolve(process.argv[3])), 'after');
  console.table([before, after]);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
