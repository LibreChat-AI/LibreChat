import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  reviewPreference,
  createWorkOrder,
  advanceWorkOrder,
  lintProse,
  checkEvidence,
  inspectReceipt,
} from './core.mjs';
import { mountWorkbench } from './view.mjs';
import { buildView } from './server.mjs';

const syntheticPreference = {
  prompt: 'What is two plus two?',
  chosen: 'Four.',
  rejected: 'Five.',
  domain: 'arithmetic',
};
const orderInput = {
  title: 'Review a sample',
  objective: 'Check the example',
  acceptanceCriteria: ['Run tests', 'Review output'],
};
const receiptInput = { requestId: 'sample-1', requestedModel: 'local-example', outcome: 'unknown' };

test('preference candidate does not record approval, and redacts common patterns', () => {
  const marker = ['pass', 'word'].join('') + '=' + 'synthetic-value';
  const result = reviewPreference({ ...syntheticPreference, prompt: marker });
  assert.equal(result.status, 'candidate_not_approved');
  assert.equal(result.redactions, 1);
  assert.ok(!JSON.stringify(result).includes('synthetic-value'));
  assert.equal(result.record.chosen, syntheticPreference.chosen);
});
test('preference candidates require distinct answers after redaction', () => {
  assert.throws(
    () => reviewPreference({ ...syntheticPreference, chosen: 'Same', rejected: 'Same' }),
    /PAIR_NOT_DISTINCT/,
  );
  assert.throws(
    () => reviewPreference({ ...syntheticPreference, approval: true }),
    /Unrecognized key/,
  );
});
test('work order transitions preserve original record, revision and criteria', () => {
  const { record } = createWorkOrder(orderInput);
  const started = advanceWorkOrder({ order: record, state: 'working', expectedRevision: 0 }).record;
  const reviewed = advanceWorkOrder({
    order: started,
    state: 'ready_for_review',
    expectedRevision: 1,
    evidence: [
      { criterionId: 'c1', description: 'Sample test output reported' },
      { criterionId: 'c2', description: 'Review reported' },
    ],
  });
  assert.equal(record.state, 'planned');
  assert.equal(started.revision, 1);
  assert.equal(reviewed.record.revision, 2);
  assert.equal(reviewed.record.id, record.id);
  assert.equal(reviewed.record.state, 'ready_for_review');
  assert.equal(reviewed.reportedCriteria, 2);
  assert.match(reviewed.limitations, /self-reported/);
});
test('work order rejects stale revisions, illegal transitions and unknown evidence', () => {
  const order = createWorkOrder(orderInput).record;
  assert.throws(
    () => advanceWorkOrder({ order, state: 'working', expectedRevision: 1 }),
    /REVISION_MISMATCH/,
  );
  assert.throws(
    () => advanceWorkOrder({ order, state: 'ready_for_review', expectedRevision: 0 }),
    /INVALID_TRANSITION/,
  );
  const working = advanceWorkOrder({ order, state: 'working', expectedRevision: 0 }).record;
  assert.throws(
    () => advanceWorkOrder({ order: working, state: 'ready_for_review', expectedRevision: 1 }),
    /MISSING_EVIDENCE/,
  );
  assert.throws(
    () =>
      advanceWorkOrder({
        order: working,
        state: 'working',
        expectedRevision: 1,
        evidence: [{ criterionId: 'bad', description: 'not valid' }],
      }),
    /INVALID_EVIDENCE/,
  );
  assert.throws(
    () =>
      advanceWorkOrder({
        order: working,
        state: 'working',
        expectedRevision: 1,
        evidence: [
          { criterionId: 'c1', description: 'One' },
          { criterionId: 'c1', description: 'Two' },
        ],
      }),
    /INVALID_EVIDENCE/,
  );
});
test('work order rejects duplicate criteria and tampered invalid evidence', () => {
  assert.throws(
    () => createWorkOrder({ ...orderInput, acceptanceCriteria: ['Same', 'Same'] }),
    /DUPLICATE_CRITERION/,
  );
  const order = createWorkOrder(orderInput).record;
  const tampered = { ...order, evidence: [{ criterionId: 'unknown', description: 'synthetic' }] };
  assert.throws(
    () => advanceWorkOrder({ order: tampered, state: 'working', expectedRevision: 0 }),
    /INVALID_EVIDENCE/,
  );
});
test('prose lint highlights exact offsets, language and case; never classifies authorship', () => {
  const text = 'A GROUNDBREAKING idea. Eine bahnbrechende Idee.';
  const result = lintProse({ text });
  assert.equal(result.findings.length, 2);
  assert.deepEqual(
    result.findings.map((item) => text.slice(item.start, item.end)),
    ['GROUNDBREAKING', 'bahnbrechende'],
  );
  assert.equal(lintProse({ text, language: 'de' }).findings.length, 1);
  assert.equal(
    lintProse({ text: 'game-changers are not necessarily game-changing' }).findings.length,
    1,
  );
  assert.match(result.limitations, /not an authorship detector/);
});
test('prose lint handles mixed Unicode and bounds findings', () => {
  const text = '🧪 ' + 'game-changing '.repeat(130);
  const result = lintProse({ text });
  assert.equal(result.findings.length, 100);
  assert.equal(result.findingLimitReached, true);
  assert.equal(text.slice(result.findings[0].start, result.findings[0].end), 'game-changing');
});
test('evidence distinguishes exact, missing, ambiguous and unknown source', () => {
  const result = checkEvidence({
    sources: [{ id: 'd1', title: 'Synthetic document', text: 'Alpha beta beta.' }],
    quotations: [
      { sourceId: 'd1', quote: 'Alpha', claim: 'Example A' },
      { sourceId: 'd1', quote: 'missing', claim: 'Example B' },
      { sourceId: 'd1', quote: 'beta', claim: 'Example C' },
      { sourceId: 'd2', quote: 'Alpha', claim: 'Example D' },
    ],
  });
  assert.deepEqual(
    result.checks.map((item) => item.status),
    ['exact_match', 'not_found', 'ambiguous', 'unknown_source'],
  );
  assert.deepEqual(result.checks[0].matches, [{ start: 0, end: 5 }]);
  assert.match(result.checks[0].sourceDigest, /^[a-f0-9]{64}$/);
  assert.match(result.limitations, /does not establish truth/);
});
test('evidence rejects duplicate source IDs and excessive aggregate input', () => {
  const source = { id: 'same', title: 'Example', text: 'Alpha' };
  const quotations = [{ sourceId: 'same', quote: 'Alpha', claim: 'Example' }];
  assert.throws(() => checkEvidence({ sources: [source, source], quotations }), /DUPLICATE_SOURCE/);
  const sources = Array.from({ length: 5 }, (_, i) => ({
    ...source,
    id: 'd' + i,
    text: 'a'.repeat(16_384),
  }));
  assert.throws(() => checkEvidence({ sources, quotations }), /INPUT_LIMIT/);
});
test('receipt does not infer unavailable served model or claim verified telemetry', () => {
  const result = inspectReceipt(receiptInput);
  assert.equal(result.record.servedModel, null);
  assert.equal(result.record.inputTokens, null);
  assert.equal(result.assurance, 'caller_declared_not_verified');
  assert.equal(result.digest, inspectReceipt(receiptInput).digest);
  assert.notEqual(result.digest, inspectReceipt({ ...receiptInput, servedModel: 'other' }).digest);
  assert.throws(() => inspectReceipt({ ...receiptInput, verified: true }), /Unrecognized key/);
  assert.throws(() => inspectReceipt({ ...receiptInput, inputTokens: -1 }));
});

test('view uses text nodes for untrusted contents; explicit review required to prepare JSON', async () => {
  const dom = new JSDOM(readFileSync(new URL('./view.html', import.meta.url), 'utf8'));
  let app;
  class FakeApp {
    constructor() {
      app = this;
    }
    async connect() {}
  }
  await mountWorkbench(FakeApp, dom.window.document);
  const result = lintProse({ text: '<img src=x onerror=alert(1)> groundbreaking' });
  app.ontoolresult({ structuredContent: result });
  const doc = dom.window.document;
  assert.equal(doc.querySelector('#result img'), null);
  assert.match(doc.getElementById('result').textContent, /<img src=x/);
  assert.equal(doc.querySelector('mark').textContent, 'groundbreaking');
  const button = doc.getElementById('prepare');
  const checkbox = doc.getElementById('reviewed');
  const output = doc.getElementById('portable');
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(output.value, '');
  checkbox.checked = true;
  checkbox.dispatchEvent(new dom.window.Event('change'));
  button.click();
  assert.equal(JSON.parse(output.value).kind, 'prose_lint');
  app.ontoolresult({ structuredContent: reviewPreference(syntheticPreference) });
  assert.equal(output.value, '');
  assert.equal(checkbox.checked, false);
  assert.equal(button.disabled, true);
  await app.onteardown();
  assert.equal(doc.getElementById('export').hidden, true);
  dom.window.close();
});

test('view renders each result category and never displays unknown receipt values as verified', async () => {
  const dom = new JSDOM(readFileSync(new URL('./view.html', import.meta.url), 'utf8'));
  let app;
  class FakeApp {
    constructor() {
      app = this;
    }
    async connect() {}
  }
  await mountWorkbench(FakeApp, dom.window.document);
  const input = [
    reviewPreference(syntheticPreference),
    createWorkOrder(orderInput),
    lintProse({ text: 'Plain text' }),
    checkEvidence({
      sources: [{ id: 'd', title: 'Synthetic', text: 'abc' }],
      quotations: [{ sourceId: 'd', quote: 'abc', claim: 'Example' }],
    }),
    inspectReceipt(receiptInput),
  ];
  for (const result of input) {
    app.ontoolresult({ structuredContent: result });
    assert.equal(dom.window.document.getElementById('export').hidden, false);
    assert.ok(
      dom.window.document.getElementById('result').textContent.includes(result.limitations),
    );
  }
  assert.match(dom.window.document.getElementById('status').textContent, /not verified/);
  assert.match(dom.window.document.getElementById('result').textContent, /Unknown/);
  app.ontoolresult({ structuredContent: { kind: 'unknown' } });
  assert.equal(dom.window.document.getElementById('export').hidden, true);
  dom.window.close();
});

test('view embeds installed SDK and exposes no external script or frame origins', () => {
  const html = buildView();
  assert.ok(!html.includes('__WORKBENCH_SCRIPT__'));
  assert.ok(html.includes('await mountWorkbench('));
  assert.ok(Buffer.byteLength(html) < 1_048_576);
  const dom = new JSDOM(html);
  assert.equal(dom.window.document.querySelectorAll('script[src], link[href], iframe').length, 0);
  assert.equal(dom.window.document.querySelectorAll('script').length, 1);
  dom.window.close();
});

const APP_URI = 'ui://local-workbench/result.html';
const appCapabilities = {
  extensions: {
    'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  },
};
const sourceServer = fileURLToPath(new URL('./server.mjs', import.meta.url));

// An isolated production-style plugin install with only the required MCP and Zod packages.
// A synthetic incompatible bundle exercises the same resolver/parser as a real SDK.
async function isolatedServer(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = join(root, 'node_modules');
  await mkdir(join(modules, '@modelcontextprotocol'), { recursive: true });
  for (const name of ['@modelcontextprotocol/sdk', 'zod']) {
    const packageRoot = dirname(findPackageJSON(name, import.meta.url));
    await symlink(packageRoot, join(modules, name), 'junction');
  }
  for (const name of ['server.mjs', 'core.mjs', 'view.html', 'view.mjs']) {
    if (scenario.missingView && name === 'view.html') continue;
    await copyFile(new URL(`./${name}`, import.meta.url), join(root, name));
  }
  if (scenario.incompatible) {
    const app = join(modules, '@modelcontextprotocol/ext-apps');
    await mkdir(app);
    await writeFile(
      join(app, 'package.json'),
      JSON.stringify({ exports: { './app-with-deps': './bundle.js', './server': './server.mjs' } }),
    );
    await writeFile(join(app, 'bundle.js'), 'export const incompatible = true;');
    await writeFile(
      join(app, 'server.mjs'),
      `export * from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/ext-apps/server'))};`,
    );
  } else if (scenario.missingView) {
    const packageRoot = dirname(findPackageJSON('@modelcontextprotocol/ext-apps', import.meta.url));
    await symlink(packageRoot, join(modules, '@modelcontextprotocol/ext-apps'), 'junction');
  }
  return join(root, 'server.mjs');
}

for (const scenario of [
  {
    name: 'App-capable client with compatible SDK',
    apps: true,
    expectedApp: true,
  },
  { name: 'standard client with installed SDK', apps: false },
  { name: 'standard client without App SDK', apps: false, isolated: true },
  {
    name: 'standard client with incompatible bundle',
    apps: false,
    isolated: true,
    incompatible: true,
  },
  { name: 'standard client without a view file', apps: false, isolated: true, missingView: true },
  { name: 'App-capable client without a view file', apps: true, isolated: true, missingView: true },
  { name: 'App-capable client without App SDK', apps: true, isolated: true },
  {
    name: 'App-capable client with incompatible bundle',
    apps: true,
    isolated: true,
    incompatible: true,
  },
]) {
  test(
    `real MCP stdio: ${scenario.name}, six tools and safe failures`,
    { timeout: 20_000 },
    async (t) => {
      const script = scenario.isolated ? await isolatedServer(t, scenario) : sourceServer;
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [script],
        stderr: 'pipe',
      });
      let stderr = '';
      transport.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      const client = new Client(
        { name: 'workbench-test', version: '1.0.0' },
        { capabilities: scenario.apps ? appCapabilities : {} },
      );
      try {
        await client.connect(transport);
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 6);
        for (const tool of listed.tools) {
          assert.equal(tool.annotations.readOnlyHint, true);
          if (scenario.expectedApp) {
            assert.equal(tool._meta.ui.resourceUri, APP_URI);
            assert.equal(tool._meta['ui/resourceUri'], APP_URI);
            assert.deepEqual(tool._meta.ui.visibility, ['model', 'app']);
          } else {
            assert.equal(tool._meta?.ui, undefined);
            assert.equal(tool._meta?.['ui/resourceUri'], undefined);
          }
        }
        const call = async (name, args) => {
          const result = await client.callTool({ name, arguments: args });
          assert.equal(result.isError, undefined);
          assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
          return result.structuredContent;
        };
        assert.equal((await call('review_preference', syntheticPreference)).kind, 'preference');
        const order = (await call('create_work_order', orderInput)).record;
        assert.equal(
          (
            await call('advance_work_order', {
              order,
              state: 'working',
              expectedRevision: 0,
            })
          ).record.state,
          'working',
        );
        assert.equal((await call('lint_prose', { text: 'groundbreaking' })).findings.length, 1);
        assert.equal(
          (
            await call('check_evidence', {
              sources: [{ id: 'd', title: 'Synthetic', text: 'abc' }],
              quotations: [{ sourceId: 'd', quote: 'abc', claim: 'Example' }],
            })
          ).checks[0].status,
          'exact_match',
        );
        assert.equal(
          (await call('inspect_receipt', receiptInput)).assurance,
          'caller_declared_not_verified',
        );
        const failed = await client.callTool({
          name: 'review_preference',
          arguments: {
            ...syntheticPreference,
            chosen: 'Same',
            rejected: 'Same',
          },
        });
        assert.equal(failed.isError, true);
        assert.equal(failed.content[0].text, 'PAIR_NOT_DISTINCT');
        const resources = await client.listResources();
        if (scenario.expectedApp) {
          assert.equal(resources.resources.length, 1);
          assert.equal(resources.resources[0].uri, APP_URI);
          const resource = await client.readResource({ uri: APP_URI });
          assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
          assert.ok(resource.contents[0].text.includes('Local Agent Workbench'));
          assert.equal(resource.contents[0]._meta.ui.csp.connectDomains.length, 0);
        } else {
          assert.deepEqual(resources.resources, []);
          await assert.rejects(client.readResource({ uri: APP_URI }), /disabled/);
        }
      } finally {
        await client.close();
      }
      if (scenario.apps && !scenario.expectedApp) {
        assert.match(stderr, /App unavailable; continuing with text tools/);
      } else {
        assert.equal(stderr, '');
      }
    },
  );
}
