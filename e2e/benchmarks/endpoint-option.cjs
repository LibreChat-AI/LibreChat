/** Build @librechat/api, then: node --expose-gc e2e/benchmarks/endpoint-option.cjs <baseline git ref> */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const inspector = require('node:inspector/promises');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const api = require('@librechat/api');
const dp = require('librechat-data-provider');

const root = path.resolve(__dirname, '../..');
const baseline = process.argv[2];
assert(baseline && global.gc, 'Pass the baseline git ref and run with --expose-gc');
const configPath = 'api/server/services/Config';
const builderPath = 'api/server/middleware/buildEndpointOption.js';
const silent = {
  error() {
    throw new Error('Unexpected benchmark middleware error');
  },
  warn() {},
};
const buildOptions = (_req, _endpoint, parsed) => parsed;
const fixtureEnv = { ENDPOINTS: 'openAI,agents,google,custom' };

function load(file, before, dependencies) {
  const source = before
    ? execFileSync('git', ['show', `${baseline}:${file}`], { cwd: root, encoding: 'utf8' })
    : readFileSync(path.join(root, file), 'utf8');
  const run = vm.runInThisContext(`(function(require, module, __dirname) { ${source}\n})`, {
    filename: file,
  });
  const mod = { exports: {} };
  run(
    (name) => {
      assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    mod,
    path.dirname(path.join(root, file)),
  );
  return mod.exports;
}

function create(before, keys, missing) {
  let probes = 0;
  let projected = 0;
  const config = {
    googleKey: keys,
    agents: { userProvide: false },
    openAI: { userProvide: false },
  };
  const loadAsyncEndpoints = load(`${configPath}/loadAsyncEndpoints.js`, before, {
    path,
    'fs/promises': {
      access: async () => {
        probes++;
        // Real libuv filesystem round trip, but never open a credential or deployment file.
        await fs.access(missing);
      },
    },
    '@librechat/data-schemas': { logger: silent },
    '@librechat/api': api,
    './EndpointService': { config },
  });
  const loadDefaultEndpointsConfig = load(`${configPath}/loadDefaultEConfig.js`, before, {
    '@librechat/api': api,
    'librechat-data-provider': dp,
    './loadAsyncEndpoints': loadAsyncEndpoints,
    './EndpointService': { config },
  });
  const service = api.createEndpointsConfigService({
    getAppConfig() {
      throw new Error('Unexpected config read');
    },
    loadDefaultEndpointsConfig,
  });
  const run = load(builderPath, before, {
    '@librechat/api': {
      ...api,
      handleError() {
        throw new Error('Unexpected request refusal');
      },
    },
    '@librechat/data-schemas': { logger: silent },
    'librechat-data-provider': dp,
    '~/server/services/Config': {
      getEndpointsConfig: async (...args) => {
        const result = await service.getEndpointsConfig(...args);
        projected += Object.keys(result).length;
        return result;
      },
    },
    '~/server/services/Endpoints/agents': { buildOptions },
    // Pre-retirement baselines still require these modules at load time.
    ...(before && {
      '~/server/services/Endpoints/assistants': {},
      '~/server/services/Endpoints/azureAssistants': {},
    }),
    '~/models': {},
  });
  return { run, counts: () => [probes, projected] };
}

const endpoint = (name, defaultParamsEndpoint) => ({
  name,
  apiKey: 'user_provided',
  baseURL: 'https://fixture.invalid',
  models: { default: ['sample'] },
  customParams: { defaultParamsEndpoint },
});

function fixture(count, name, enforced) {
  const endpoints = {
    custom: Array.from({ length: count - 2 }, (_, i) => endpoint(`fixture-${i}`, 'anthropic')),
  };
  endpoints.custom.splice(0, 0, endpoint('Selected', 'anthropic'), endpoint('vertexai', 'google'));
  const body = {
    endpoint: name,
    endpointType: 'custom',
    model: 'sample',
    ...(name === 'Selected' ? { maxOutputTokens: 128 } : { thinkingBudget: 128 }),
    ...(enforced && { spec: 'required' }),
  };
  const modelSpecs = enforced
    ? {
        enforce: true,
        list: [
          {
            name: 'required',
            preset: { endpoint: name, model: 'enforced-model', maxOutputTokens: 256 },
          },
        ],
      }
    : undefined;
  return () => ({
    body: { ...body },
    config: { endpoints, modelSpecs },
    baseUrl: '/api/agents/chat',
  });
}

const bytes = (node) => node.selfSize + node.children.reduce((sum, child) => sum + bytes(child), 0);
async function measure(service, make, iterations, sample) {
  let output;
  const next = () => {};
  const startCounts = service.counts();
  global.gc();
  if (sample)
    await sample.post('HeapProfiler.startSampling', {
      samplingInterval: 4096,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    const req = make();
    await service.run(req, {}, next);
    output = req.body.endpointOption;
    assert(output);
  }
  const elapsed = performance.now() - start;
  const used = process.cpuUsage(cpu);
  const alloc = sample
    ? bytes((await sample.post('HeapProfiler.stopSampling')).profile.head) / iterations
    : undefined;
  const [probes, entries] = service.counts().map((n, i) => (n - startCounts[i]) / iterations);
  return {
    output,
    probes,
    entries,
    us: (1000 * elapsed) / iterations,
    cpu: (used.user + used.system) / iterations,
    alloc,
  };
}

const median = (runs, field) =>
  runs
    .map((run) => run[field])
    .sort((a, b) => a - b)
    [Math.floor(runs.length / 2)].toFixed(1);
async function main() {
  Object.assign(process.env, fixtureEnv);
  delete process.env.GOOGLE_SERVICE_KEY_FILE;
  const scratch = mkdtempSync(path.join(__dirname, '.endpoint-option-'));
  const missing = path.join(scratch, 'missing');
  const sample = new inspector.Session();
  sample.connect();
  try {
    for (const [count, name, enforced, keys] of [
      [2, 'openAI', false, ''],
      [2, 'Selected', false, ''],
      [198, 'Selected', false, ''],
      [198, 'Selected', true, ''],
      [198, 'Selected', true, 'user_provided'],
      [198, 'vertexai', false, ''],
      [198, 'google', false, ''],
    ]) {
      const make = fixture(count, name, enforced);
      const services = [create(true, keys, missing), create(false, keys, missing)];
      const runs = [[], []];
      await measure(services[0], make, 150);
      await measure(services[1], make, 150);
      for (let i = 0; i < 3; i++) {
        for (const side of [i % 2, (i + 1) % 2])
          runs[side].push(await measure(services[side], make, 1000));
      }
      const allocations = [];
      for (const service of services)
        allocations.push((await measure(service, make, 1000, sample)).alloc.toFixed(0));
      assert.deepEqual(runs[0][0].output, runs[1][0].output);
      if (name === 'Selected')
        assert.equal(runs[1][0].output.maxOutputTokens, enforced ? 256 : 128);
      if (name === 'vertexai' || name === 'google')
        assert.equal(runs[1][0].output.thinkingBudget, 128);
      const result = Object.fromEntries(
        ['probes', 'entries', 'us', 'cpu'].map((field) => [
          field,
          runs.map((group) => median(group, field)).join(' → '),
        ]),
      );
      console.log({
        count,
        name,
        enforced,
        googleKeyConfigured: Boolean(keys),
        ...result,
        sampledBytes: allocations.join(' → '),
      });
    }
  } finally {
    sample.disconnect();
    rmSync(scratch, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
