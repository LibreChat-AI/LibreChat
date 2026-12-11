import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const surfaces = [
  { name: 'chat', path: 'chat/completions' },
  { name: 'responses', path: 'responses' },
  { name: 'messages', path: 'messages' },
  { name: 'registered-worker', path: 'responses' },
];

function endpoint(value, managed) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw Error('Use a clean API base URL.');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local && (!managed || url.protocol !== 'https:'))
    throw Error('Remote targets require HTTPS and explicit managed mode.');
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('HTTP or HTTPS required.');
  return url.href.replace(/\/$/, '');
}

function body(surface, model, prompt, options = {}) {
  const { stream = false, file } = options;
  const retention = options.store == null ? {} : { store: options.store };
  const filePart = file ? { type: 'input_file', file_id: file } : undefined;
  if (surface === 'messages')
    return {
      model,
      max_tokens: 128,
      stream,
      ...retention,
      messages: [
        {
          role: 'user',
          content: file
            ? [
                { type: 'text', text: prompt },
                { type: 'document', source: { type: 'file', file_id: file } },
              ]
            : prompt,
        },
      ],
    };
  if (surface === 'chat')
    return {
      model,
      stream,
      ...retention,
      messages: [
        {
          role: 'user',
          content: file
            ? [
                { type: 'text', text: prompt },
                { type: 'file', file: { file_id: file } },
              ]
            : prompt,
        },
      ],
    };
  return {
    model,
    stream,
    ...retention,
    input: file
      ? [{ role: 'user', content: [{ type: 'input_text', text: prompt }, filePart] }]
      : prompt,
  };
}
function content(surface, packet) {
  if (surface === 'chat') return packet.choices?.[0]?.message?.content;
  const parts =
    surface === 'messages' ? packet.content : packet.output?.flatMap((item) => item.content ?? []);
  return parts?.map((part) => part.text ?? '').join('');
}
function credential(surface, key) {
  return surface === 'messages'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: 'Bearer ' + key };
}

async function* events(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      if (pending.length > 4 * 1024 * 1024) throw Error('Oversized SSE frame');
      let marker;
      while ((marker = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, marker.index);
        pending = pending.slice(marker.index + marker[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data) yield data === '[DONE]' ? data : JSON.parse(data);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Explicit local operator code may inspect private deployment metrics without adding public routes. */
export async function loadOperatorEvidence(file) {
  if (!file) return {};
  const { createEvidence } = await import(pathToFileURL(resolve(file)).href);
  if (typeof createEvidence !== 'function')
    throw Error('Evidence module must export createEvidence().');
  const evidence = await createEvidence();
  const supported = [
    'readUsage',
    'verifyCancellation',
    'recoveryFixture',
    'waitForBackgroundStart',
  ];
  const result = {};
  for (const key of supported) {
    if (evidence[key] === undefined) continue;
    if (typeof evidence[key] !== 'function') throw Error('Invalid evidence callback: ' + key);
    result[key] = evidence[key];
  }
  return result;
}

function routingHeaders(headers = {}) {
  const checked = new Headers(headers);
  for (const name of [
    'authorization',
    'x-api-key',
    'anthropic-version',
    'host',
    'content-length',
    'content-type',
    'cookie',
  ])
    if (checked.has(name)) throw Error('Use the dedicated credential and protocol settings.');
  return Object.fromEntries(checked);
}

export async function runRemoteAcceptance(config) {
  const base = endpoint(config.baseURL, config.managed === true);
  if (
    !config.key ||
    !config.agent ||
    !config.workerAgent ||
    !config.workerProof ||
    config.workerAgent === config.agent
  )
    throw Error('Supply two distinct agent IDs, a credential and a worker-only proof.');
  const callerHeaders = routingHeaders(config.headers);
  const otherHeaders = routingHeaders(config.foreignHeaders);
  let deniedTenantHeaders;
  if (config.deniedTenantHeaders) deniedTenantHeaders = routingHeaders(config.deniedTenantHeaders);
  else if (config.foreignTenant) deniedTenantHeaders = { 'x-tenant-id': config.foreignTenant };
  const receipts = [];
  const safeFailures = [];
  async function probe(surface, criterion, fn) {
    try {
      const evidence = await fn();
      receipts.push({ surface, criterion, ...evidence });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Check failed';
      let reason = 'Response did not satisfy the assertion.';
      if (Number.isInteger(error?.actual) && Number.isInteger(error?.expected))
        reason = 'Expected ' + error.expected + ', received ' + error.actual + '.';
      else if (message.startsWith('Receipt: ')) reason = message;
      receipts.push({ surface, criterion, status: 'failed', evidence: reason });
      safeFailures.push({ surface, criterion });
    }
  }
  const pass = (evidence) => ({ status: 'passed', evidence });
  const gap = (evidence) => ({ status: 'unverified', evidence });
  const http = (
    path,
    key,
    method = 'GET',
    data,
    signal,
    surface = 'responses',
    extraHeaders = {},
  ) =>
    fetch(base + '/v1/' + path, {
      method,
      redirect: 'error',
      headers: {
        ...(key === config.foreignKey ? otherHeaders : callerHeaders),
        ...credential(surface, key),
        ...extraHeaders,
        ...(data && { 'Content-Type': 'application/json' }),
      },
      ...(data && { body: JSON.stringify(data) }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
    });
  for (const { name, path } of surfaces) {
    const worker = name === 'registered-worker';
    const model = worker ? config.workerAgent : config.agent;
    const send = (key, prompt, options = {}, signal) =>
      http(path, key, 'POST', body(name, model, prompt, options), signal, name);
    let completed;
    await probe(name, 'authentication', async () => {
      const denied = await send('invalid-acceptance-credential', 'hello');
      assert.equal(denied.status, 401);
      const accepted = await send(config.key, 'hello', { store: true });
      assert.equal(accepted.status, 200);
      completed = await accepted.json();
      assert.equal(typeof completed.id, 'string');
      assert.ok(content(name, completed));
      if (worker) assert.ok(content(name, completed).includes(config.workerProof));
      return pass(
        worker
          ? 'Signed worker run returned the independent worker marker; invalid key returned 401.'
          : 'Authenticated request completed; invalid credential returned 401.',
      );
    });
    await probe(name, 'owner isolation', async () => {
      if (!config.foreignKey || !config.foreignAgent)
        return gap('Supply a second admitted owner and its own agent.');
      const own = await http('responses', config.foreignKey, 'POST', {
        model: config.foreignAgent,
        input: 'hello',
        store: false,
      });
      assert.equal(own.status, 200);
      const denied = await send(config.foreignKey, 'hello');
      assert.ok([401, 403, 404].includes(denied.status));
      if (completed) {
        const type = name === 'chat' ? 'chat/completions' : 'responses';
        const read = await http(type + '/' + encodeURIComponent(completed.id), config.foreignKey);
        if (name === 'chat' && read.status === 401)
          return gap(
            'A supported owner-scoped stored Chat read is required to distinguish foreign ownership from a missing route.',
          );
        assert.equal(read.status, 404);
      }
      return pass('Foreign credential was denied agent execution and any supported stored lookup.');
    });
    await probe(name, 'tenant isolation', async () => {
      if (!deniedTenantHeaders)
        return gap('No independently trusted mismatched tenant was configured.');
      const denied = await http(
        path,
        config.key,
        'POST',
        body(name, model, 'hello'),
        undefined,
        name,
        deniedTenantHeaders,
      );
      assert.ok(
        [401, 403, 404].includes(denied.status),
        'Receipt: foreign tenant could execute the agent.',
      );
      return pass('Trusted tenant differs from the authenticated owner and execution was denied.');
    });
    await probe(name, 'usage', async () => {
      assert.ok(completed);
      const usage = completed.usage;
      const input = name === 'chat' ? usage?.prompt_tokens : usage?.input_tokens;
      const output = name === 'chat' ? usage?.completion_tokens : usage?.output_tokens;
      if (!Number.isFinite(input) || !Number.isFinite(output) || input + output === 0)
        return gap('No nonzero model token accounting was reported.');
      if (!config.readUsage)
        return gap(
          'Response counts are available; durable owner-scoped accounting evidence was not supplied.',
        );
      const billed = await config.readUsage(name, completed.id);
      assert.equal(billed.input, input);
      assert.equal(billed.output, output);
      return pass(
        'Reply and owner/run-scoped billing ledger agree on ' +
          input +
          ' input tokens and ' +
          output +
          ' output tokens.',
      );
    });
    await probe(name, 'storage', async () => {
      assert.ok(completed);
      const type = name === 'chat' ? 'chat/completions' : 'responses';
      const found = await http(type + '/' + encodeURIComponent(completed.id), config.key);
      if (
        name === 'chat' &&
        ([401, 404, 405].includes(found.status) ||
          !found.headers.get('content-type')?.includes('application/json'))
      )
        return gap(
          'Official stored completion GET did not return a JSON record. HTTP ' + found.status + '.',
        );
      assert.equal(found.status, 200);
      const read = await found.json();
      assert.equal(read.id, completed.id);
      assert.equal(content(name === 'chat' ? 'chat' : 'responses', read), content(name, completed));
      const transient = await send(config.key, 'hello');
      assert.equal(transient.status, 200);
      const hidden = await http(
        type + '/' + encodeURIComponent((await transient.json()).id),
        config.key,
      );
      assert.equal(hidden.status, 404);
      return pass('Owner read back the same retained identifier and output.');
    });
    await probe(name, 'stream completion', async () => {
      const response = await send(config.key, 'hello', { stream: true });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /event-stream/);
      let terminal = false;
      let proof = '';
      for await (const frame of events(response)) {
        if (typeof frame === 'object') {
          if (frame.type === 'message_stop' || frame.type === 'response.completed') terminal = true;
          if (frame.type === 'response.output_text.delta') proof += frame.delta;
        } else if (name === 'chat' && frame === '[DONE]') terminal = true;
      }
      assert.ok(terminal);
      if (worker) assert.ok(proof.includes(config.workerProof));
      return pass('Parsed the native SSE terminal event.');
    });
    await probe(name, 'file delivery', async () => {
      if (!config.file || !config.filePrompt || !config.fileProof)
        return gap('No owner-uploaded fixture and model-visible file assertion were supplied.');
      const response = await send(config.key, config.filePrompt, { file: config.file });
      assert.equal(response.status, 200);
      const output = content(name, await response.json());
      assert.ok(output.includes(worker ? config.workerFileProof : config.fileProof));
      const denied = await send(config.key, config.filePrompt, {
        file: '00000000-0000-4000-8000-000000000000',
      });
      assert.equal(denied.status, 404);
      return pass('Model or worker returned the fixture proof; an unknown file returned 404.');
    });
    await probe(name, 'tool result', async () => {
      if (worker) {
        if (!config.workerToolPrompt || !config.workerToolProof)
          return gap(
            'No registered-worker host-tool prompt and expected tool result were supplied.',
          );
        const result = await send(config.key, config.workerToolPrompt);
        assert.equal(result.status, 200);
        const text = content(name, await result.json());
        assert.ok(
          text?.includes(config.workerProof) && text.includes(config.workerToolProof),
          'Receipt: worker response did not contain the host tool result.',
        );
        return pass('Independent worker received the result of its host tool call.');
      }
      const call = 'call_acceptance';
      const toolName = name === 'chat' ? 'calculator' : 'client_lookup';
      let data;
      if (name === 'chat')
        data = {
          model,
          messages: [
            { role: 'user', content: config.toolPrompt ?? 'Repeat the tool result' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: call,
                  type: 'function',
                  function: { name: toolName, arguments: '{"input":"1+1"}' },
                },
              ],
            },
            { role: 'tool', tool_call_id: call, content: 'acceptance tool receipt' },
          ],
        };
      else if (name === 'messages')
        data = {
          model,
          max_tokens: 128,
          messages: [
            { role: 'user', content: config.toolPrompt ?? 'Repeat the tool result' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: call, name: toolName, input: { input: '1+1' } }],
            },
            {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: call, content: 'acceptance tool receipt' },
              ],
            },
          ],
        };
      else
        data = {
          model,
          input: [
            { role: 'user', content: config.toolPrompt ?? 'Repeat the tool result' },
            { type: 'function_call', call_id: call, name: toolName, arguments: '{"input":"1+1"}' },
            { type: 'function_call_output', call_id: call, output: 'acceptance tool receipt' },
          ],
        };
      const schema = { type: 'object', properties: {}, additionalProperties: false };
      if (name === 'messages') data.tools = [{ name: 'client_lookup', input_schema: schema }];
      if (name === 'responses')
        data.tools = [{ type: 'function', name: 'client_lookup', parameters: schema }];
      const response = await http(path, config.key, 'POST', data, undefined, name);
      assert.equal(response.status, 200);
      assert.ok(
        content(name, await response.json())?.includes('acceptance tool receipt'),
        'Receipt: the model did not echo the client tool output.',
      );
      return pass('A replayed caller tool result reached the administered model.');
    });
    await probe(name, 'cancellation', async () => {
      const abort = new AbortController();
      const marker = name + '-' + crypto.randomUUID();
      const response = await send(
        config.key,
        (config.slowPrompt ?? 'Count slowly to 100 ') + marker,
        { stream: true },
        abort.signal,
      );
      assert.equal(response.status, 200);
      for await (const first of events(response)) {
        assert.ok(first && first !== '[DONE]');
        let text;
        if (name === 'chat') text = first.choices?.[0]?.delta?.content;
        else if (name === 'messages') text = first.delta?.text;
        else if (first.type === 'response.output_text.delta') text = first.delta;
        if (!text) continue;
        abort.abort();
        break;
      }
      assert.ok(abort.signal.aborted);
      if (config.verifyCancellation && (await config.verifyCancellation(name, marker)))
        return pass(
          'Client disconnected after the first content token and the active execution signal aborted.',
        );
      return {
        status: 'partial',
        evidence:
          'Client closed a live stream after its first SSE frame. Server-side termination requires a run-lifecycle receipt.',
      };
    });
    await probe(name, 'recovery', async () => {
      if (name === 'chat' || name === 'messages') {
        if (!config.recoveryFixture)
          return gap(
            'The foreground recovery check requires a fixture with a tool-execution and billing receipt.',
          );
        const type = name === 'chat' ? 'chat/completions' : 'responses';
        const guard = await http(type + '/' + encodeURIComponent(completed.id), config.key);
        if (
          guard.status !== 200 ||
          !guard.headers.get('content-type')?.includes('application/json')
        )
          return gap('The foreground endpoint did not expose an owner-readable stored completion.');
        const read = (id, key = config.key) => http(type + '/' + encodeURIComponent(id), key);
        for (const mode of ['completed', 'cancelled']) {
          const fixture = await config.recoveryFixture(name, mode);
          const abort = new AbortController();
          const response = await send(
            config.key,
            fixture.prompt,
            { stream: true, store: true },
            abort.signal,
          );
          assert.equal(response.status, 200);
          let id;
          for await (const frame of events(response)) {
            if (typeof frame !== 'object') continue;
            id ??= frame.id ?? frame.message?.id;
            const text = name === 'chat' ? frame.choices?.[0]?.delta?.content : frame.delta?.text;
            if (!id) continue;
            if (mode === 'cancelled') {
              await fixture.waitForActive();
              abort.abort();
              break;
            }
            if (!text) continue;
            if (mode === 'completed') {
              let retained = false;
              for (let i = 0; i < 30; i++) {
                const lookup = await read(id);
                if (lookup.status === 200) {
                  const record = await lookup.json();
                  if (
                    content(name === 'chat' ? 'chat' : 'responses', record)?.includes(fixture.proof)
                  ) {
                    retained = true;
                    break;
                  }
                }
                await delay(150);
              }
              assert.ok(
                retained,
                'Receipt: completed stream did not produce the expected durable record.',
              );
            }
            abort.abort();
            break;
          }
          assert.ok(
            id && abort.signal.aborted,
            'Receipt: foreground stream did not reach its fixture boundary.',
          );
          const before = await fixture.inspect(id);
          assert.equal(before.tools, 1);
          if (mode === 'cancelled')
            assert.ok(
              before.cancelled,
              'Receipt: provider did not confirm the interrupted execution.',
            );
          if (mode === 'completed')
            assert.ok(
              before.charges.length > 0,
              'Receipt: completed turn has no durable billing evidence.',
            );
          for (let i = 0; i < 2; i++) {
            const got = await read(id);
            if (mode === 'completed') assert.equal(got.status, 200);
            else if (got.status === 200) {
              const record = await got.json();
              assert.ok(
                ['cancelled', 'incomplete', 'failed'].includes(record.status),
                'Receipt: interrupted stream returned a completed record.',
              );
            } else assert.equal(got.status, 404);
          }
          if (config.foreignKey) assert.equal((await read(id, config.foreignKey)).status, 404);
          const after = await fixture.inspect(id);
          assert.deepEqual(
            after,
            before,
            'Receipt: reading the run repeated a tool effect or changed its billing.',
          );
        }
        return pass(
          'Completed turn recovered by owner ID after a lost terminal frame. In-flight cancellation reached the provider. Reading either ID performed no duplicate calculator call or billing entry.',
        );
      }
      if (!config.background)
        return gap('Durable background recovery requires an enabled background-agent fixture.');
      const marker = name + '-' + crypto.randomUUID();
      const response = await http('responses', config.key, 'POST', {
        model,
        input: (config.slowPrompt ?? 'Count slowly to 100 ') + marker,
        background: true,
        store: true,
      });
      const record = await response.json();
      if (
        response.status === 409 &&
        (record.error?.code === 'response_unavailable' ||
          record.error?.message === 'response_unavailable')
      )
        return gap(
          'Storage refused durable admission in this deployment (409 response_unavailable).',
        );
      assert.equal(response.status, 202);
      assert.equal(typeof record.id, 'string');
      let started = false;
      let observationError;
      try {
        started = Boolean(await config.waitForBackgroundStart?.(name, marker, record.id));
      } catch (cause) {
        observationError = cause;
      }
      const stop = await http(
        'responses/' + encodeURIComponent(record.id) + '/cancel',
        config.key,
        'POST',
        {},
      );
      assert.ok([200, 202].includes(stop.status));
      if (observationError) throw observationError;
      for (let attempt = 0; attempt < 30; attempt++) {
        const current = await http('responses/' + encodeURIComponent(record.id), config.key);
        assert.equal(current.status, 200);
        if ((await current.json()).status === 'cancelled')
          return started
            ? pass(
                'Observed execution start, reconnected by durable run ID, and observed terminal cancellation.',
              )
            : gap(
                'Durable cancellation succeeded; independent proof of prior execution start was unavailable.',
              );
        await delay(250);
      }
      throw Error('Expected terminal cancellation');
    });
  }
  return {
    receipts,
    failed: safeFailures.length,
    complete: receipts.every((row) => row.status === 'passed'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const index = process.argv.indexOf('--evidence-module');
  if (index >= 0 && (!process.argv[index + 1] || process.argv[index + 1].startsWith('--')))
    throw Error('Supply a local module path.');
  const operator = await loadOperatorEvidence(index >= 0 ? process.argv[index + 1] : undefined);
  const result = await runRemoteAcceptance({
    ...operator,
    headers: env.AGENT_ACCEPTANCE_HEADERS && JSON.parse(env.AGENT_ACCEPTANCE_HEADERS),
    foreignHeaders:
      env.AGENT_ACCEPTANCE_FOREIGN_HEADERS && JSON.parse(env.AGENT_ACCEPTANCE_FOREIGN_HEADERS),
    deniedTenantHeaders:
      env.AGENT_ACCEPTANCE_DENIED_TENANT_HEADERS &&
      JSON.parse(env.AGENT_ACCEPTANCE_DENIED_TENANT_HEADERS),
    baseURL: env.AGENT_ACCEPTANCE_BASE_URL ?? 'http://127.0.0.1:3080/api/agents',
    managed: process.argv.includes('--managed'),
    key: env.AGENT_ACCEPTANCE_KEY,
    agent: env.AGENT_ACCEPTANCE_AGENT,
    workerAgent: env.AGENT_ACCEPTANCE_WORKER,
    workerProof: env.AGENT_ACCEPTANCE_WORKER_PROOF,
    foreignKey: env.AGENT_ACCEPTANCE_FOREIGN_KEY,
    foreignAgent: env.AGENT_ACCEPTANCE_FOREIGN_AGENT,
    toolPrompt: env.AGENT_ACCEPTANCE_TOOL_PROMPT,
    foreignTenant: env.AGENT_ACCEPTANCE_FOREIGN_TENANT,
    workerToolPrompt: env.AGENT_ACCEPTANCE_WORKER_TOOL_PROMPT,
    workerToolProof: env.AGENT_ACCEPTANCE_WORKER_TOOL_PROOF,
    file: env.AGENT_ACCEPTANCE_FILE,
    filePrompt: env.AGENT_ACCEPTANCE_FILE_PROMPT,
    fileProof: env.AGENT_ACCEPTANCE_FILE_PROOF,
    workerFileProof: env.AGENT_ACCEPTANCE_WORKER_FILE_PROOF,
    slowPrompt: env.AGENT_ACCEPTANCE_SLOW_PROMPT,
    background: env.AGENT_ACCEPTANCE_BACKGROUND === 'true',
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.complete) process.exitCode = 1;
}
