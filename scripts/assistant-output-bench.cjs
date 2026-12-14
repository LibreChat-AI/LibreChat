const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { GraphEvents, Providers } = require('@librechat/agents');
const { HumanMessage } = require('@librechat/agents/langchain/messages');
const {
  configureMessageFilterRegexValidator,
  countTokens,
  createRun,
  processAssistantStream,
} = require('@librechat/api');
const { tenantStorage } = require('@librechat/data-schemas');
const { FileSources } = require('librechat-data-provider');

const marker = 'synthetic private marker';
const chunk = 'This is an approved sentence. '.repeat(4);
const approved = Array(40).fill(chunk);
const blocked = [...approved.slice(0, 12), 'synthetic private ', 'marker', ...approved.slice(12)];
const interval = 10;
const samples = 20;
const policy = {
  timeoutMs: 5_000,
  starterPatterns: [],
  customPatterns: [{ id: 'fixture', label: 'Fixture marker', regex: marker }],
};
const profiles = [
  { name: 'whole reply (#18855 behavior)', policy },
  { name: 'B2 (#19720)', policy: { ...policy, batching: { batchBytes: 512, flushMs: 25 } } },
];

function send(res, delta, finishReason = null) {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-benchmark',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-4o-mini',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

async function serve(req, res, sample) {
  const call = { prompt: '', generated: '', finished: false };
  sample.calls.push(call);
  const { promise, resolve } = Promise.withResolvers();
  call.closed = promise;
  const controller = new AbortController();
  res.once('close', () => {
    controller.abort();
    resolve();
  });
  req.setEncoding('utf8');
  let body = '';
  for await (const part of req) body += part;
  call.prompt = JSON.stringify(JSON.parse(body).messages);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [index, content] of sample.fixture.entries()) {
    if (controller.signal.aborted) return;
    call.generated += content;
    send(res, { ...(index === 0 && { role: 'assistant' }), content });
    try {
      await delay(interval, undefined, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    }
  }
  call.finished = true;
  send(res, {}, 'stop');
  res.end('data: [DONE]\n\n');
}

async function measure(port, id, sample, profile) {
  const messages = [new HumanMessage('Please explain.')];
  const signal = AbortSignal.timeout(10_000);
  let first;
  let output = '';
  const run = await createRun({
    agents: [
      {
        id: 'assistant-output-benchmark',
        name: 'Assistant output benchmark',
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
        model_parameters: {
          model: 'gpt-4o-mini',
          apiKey: 'benchmark',
          configuration: { baseURL: `http://127.0.0.1:${port}/${id}/v1` },
          useResponsesApi: false,
        },
      },
    ],
    signal,
    messages,
    interactiveAssistant: true,
    user: { id: 'benchmark' },
    tokenCounter: () => 1,
    appConfig: {
      config: { outputProtection: { version: 1, assistantText: profile.policy } },
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    },
    customHandlers: {
      [GraphEvents.ON_MESSAGE_DELTA]: {
        handle(_event, { delta }) {
          for (const part of delta.content ?? []) {
            if (part.type !== 'text' || !part.text) continue;
            first ??= performance.now();
            output += part.text;
          }
        },
      },
    },
  });
  const batched = profile.policy.batching != null;
  assert.equal(run.Graph.providerTextProtection.batching != null, batched);
  const start = performance.now();
  const stream = tenantStorage.run({ userId: 'benchmark' }, () =>
    processAssistantStream(run, { messages }, { version: 'v2', signal }),
  );
  if (sample.fixture === blocked) {
    await assert.rejects(stream, { code: 'blocked' });
  } else {
    await stream;
  }
  const done = performance.now();
  const call = sample.calls[0];
  assert.equal(sample.calls.length, 1);
  await Promise.race([
    call.closed,
    delay(2_000, undefined, { ref: false }).then(() => {
      throw new Error('Fixture provider connection did not close');
    }),
  ]);
  if (sample.fixture === approved) {
    assert.equal(output, approved.join(''));
    assert.equal(call.finished, true);
  } else if (batched) {
    assert(output.length > 0 && approved.slice(0, 12).join('').startsWith(output));
    assert.equal(call.finished, false);
  } else {
    assert.equal(output, '');
    assert.equal(call.finished, true);
  }
  return {
    first: first == null ? null : first - start,
    done: done - start,
    calls: sample.calls.length,
    prompt: call.prompt,
    inputTokens: await countTokens(call.prompt),
    outputTokens: await countTokens(call.generated),
  };
}

function percentile(runs, key, quantile) {
  const times = runs
    .map((run) => run[key])
    .filter((time) => time != null)
    .sort((a, b) => a - b);
  return times.length === 0
    ? null
    : Number(times[Math.ceil(times.length * quantile) - 1].toFixed(1));
}

async function main() {
  configureMessageFilterRegexValidator();
  const active = new Map();
  const server = createServer((req, res) => {
    const sample = active.get(req.url.split('/')[1]);
    if (sample == null) {
      res.writeHead(404).end();
      return;
    }
    void serve(req, res, sample).catch((error) => res.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const { port } = server.address();
    const rows = [];
    let sequence = 0;
    console.log({
      node: process.version,
      intervalMs: interval,
      samples,
      tokenizer: 'o200k_base (not billing)',
    });
    for (const [scenario, fixture] of [
      ['approved', approved],
      ['late block', blocked],
    ]) {
      const results = profiles.map(() => []);
      for (let round = 0; round < samples + 2; round++) {
        for (let offset = 0; offset < profiles.length; offset++) {
          const index = (round + offset) % profiles.length;
          const id = String(++sequence);
          const sample = { fixture, calls: [] };
          active.set(id, sample);
          const result = await measure(port, id, sample, profiles[index]);
          active.delete(id);
          if (round >= 2) results[index].push(result);
        }
      }
      const prompt = results[0][0].prompt;
      for (const [index, runs] of results.entries()) {
        assert(runs.every((run) => run.prompt === prompt));
        rows.push({
          scenario,
          mode: profiles[index].name,
          firstP50Ms: percentile(runs, 'first', 0.5),
          firstP95Ms: percentile(runs, 'first', 0.95),
          doneP50Ms: percentile(runs, 'done', 0.5),
          doneP95Ms: percentile(runs, 'done', 0.95),
          calls: runs.reduce((total, run) => total + run.calls, 0),
          inputTokens: runs[0].inputTokens,
          outputTokensP50: percentile(runs, 'outputTokens', 0.5),
          outputTokensP95: percentile(runs, 'outputTokens', 0.95),
        });
      }
    }
    console.table(rows);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
