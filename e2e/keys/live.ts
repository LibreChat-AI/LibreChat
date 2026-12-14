/**
 * Live test for agent runs started with a personal API key.
 *
 *   bun e2e/keys/live.ts [--rows 1,2.headers,6.rate] [--dry-run] [--verbose]
 *
 * Sends real requests to a running deployment and prints one line per case: case, result, HTTP
 * status, duration, and on failure the error code and a truncated body. Everything it needs comes
 * from the environment (see `ENV` below and e2e/README.md); a case whose setup is missing reports
 * `skipped` with the variable it needs. It never prints the key or any token.
 */

type Outcome = 'pass' | 'fail' | 'skipped';

interface Result {
  outcome: Outcome;
  status?: number;
  code?: string;
  note?: string;
  body?: string;
  /** The agent's answer and its tools' output, for cases that check them further. */
  answer?: string;
  output?: string;
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
  /** Parsed `data:` lines of an SSE reply, `[DONE]` kept as the string. */
  events: unknown[];
  ms: number;
}

interface Case {
  id: string;
  title: string;
  /** What the case sends and what it expects; `--dry-run` prints this. */
  plan: string;
  /** Environment variables the case needs; any unset one skips it. */
  needs: string[];
  /** Why the case cannot run here, whatever the setup (e.g. a feature turned off). */
  blocked?: () => string | undefined;
  run: () => Promise<Result>;
}

/** Every variable the script reads, with what it is for. */
const ENV: Record<string, string> = {
  LIVE_BASE_URL: 'Deployment origin, e.g. http://localhost:3080 (default).',
  LIVE_KEY: 'Personal API key (sk-...) of the test user. Required except for --dry-run.',
  LIVE_AGENT: 'Agent with no tools, usable by the key owner.',
  LIVE_AGENT_HEADERS: 'Agent whose only tools come from an MCP server with fixed headers.',
  LIVE_AGENT_USERVARS: 'Agent whose MCP server uses values the owner saved.',
  LIVE_AGENT_OAUTH: 'Agent whose MCP server uses a stored OAuth login that can refresh.',
  LIVE_AGENT_SIGNIN:
    'Agent with tools from two MCP servers, one of which needs a new sign-in (no usable stored login). Name its tools, or use sys__all__sys_mcp_<server>; a bare sys__server__sys_mcp_<server> pin loads no tools.',
  LIVE_AGENT_CODE: 'Agent with code execution.',
  LIVE_AGENT_FILES: 'Agent with file search over at least one indexed file.',
  LIVE_AGENT_WEB: 'Agent with web search.',
  LIVE_AGENT_APPROVAL: 'Agent with a harmless tool that requires approval.',
  LIVE_AGENT_DENIED: 'Agent the key owner cannot use (lost access, or never had it).',
  LIVE_AGENT_DELEGATED: 'Agent with an MCP server, on a deployment in delegated mode.',
  LIVE_TOOL_APPROVED: 'In delegated mode: tool name (or part of it) the key is approved for.',
  LIVE_TOOL_UNAPPROVED: 'In delegated mode: tool name (or part of it) the key is not approved for.',
  LIVE_KEY_EXPIRED: 'A key past its expiry.',
  LIVE_KEY_DELETED: 'A key that was deleted.',
  LIVE_KEY_STRICT: 'A key created with mcpStrict on, for the strict sign-in case.',
  LIVE_KEY_EMPTY: "A key whose owner's balance is exhausted (balance enabled).",
  LIVE_AGENT_EMPTY: 'Agent the LIVE_KEY_EMPTY owner can use; defaults to LIVE_AGENT.',
  LIVE_KEY_DELEGATED: 'In delegated mode: a key approved for LIVE_TOOL_APPROVED on that agent.',
  LIVE_KEY_UNGRANTED: 'In delegated mode: a key with no approval for that agent.',
  LIVE_RATE_MAX: 'Runs per user per window on the deployment (AGENT_RUN_USER_MAX); default 40.',
  LIVE_CONCURRENT_MAX: 'Runs in flight per user (AGENT_RUN_CONCURRENT_MAX); default 10.',
  LIVE_LONG_SECONDS: 'Least length of the long run, in seconds; default 180.',
  LIVE_LONG_LINES: 'Lines the long run asks for; default sized for about 30 tokens a second.',
  LIVE_MAX_GAP_SECONDS: 'Longest silence allowed between stream events, in seconds; default 30.',
  LIVE_REPLICA_URLS: 'Two or more origins that each reach one replica directly, comma-separated.',
  LIVE_BACKGROUND: 'Set to 1 when remoteApi.background.enabled is on; else background cases skip.',
  LIVE_TIMEOUT_SECONDS: 'Longest wait for one ordinary run; default 120.',
  LIVE_APPROVAL_WAIT_SECONDS: 'Longest wait for the owner to approve in the browser; default 600.',
};

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const verbose = args.includes('--verbose');
const rowsArg = args.find((arg) => arg.startsWith('--rows'));
function rowsOption(): string | undefined {
  if (rowsArg == null) return undefined;
  return rowsArg.includes('=') ? rowsArg.slice('--rows='.length) : args[args.indexOf(rowsArg) + 1];
}
const rowsValue = rowsOption();
const filters = rowsValue
  ?.split(',')
  .map((value) => value.trim())
  .filter(Boolean);

if (args.includes('--help') || args.includes('-h')) {
  console.log('bun e2e/keys/live.ts [--rows 1,2.headers,6.rate] [--dry-run] [--verbose]\n');
  for (const [name, text] of Object.entries(ENV)) console.log(`  ${name.padEnd(28)} ${text}`);
  process.exit(0);
}

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function num(name: string, fallback: number): number {
  const value = Number(env(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const base = (env('LIVE_BASE_URL') ?? 'http://localhost:3080').replace(/\/+$/, '');
const api = `${base}/api/agents/v1`;
const timeoutMs = num('LIVE_TIMEOUT_SECONDS', 120) * 1000;
const nonce = Math.random().toString(36).slice(2, 8);

/** Every secret the script holds, so any echo of one in a body is masked before printing. */
const secrets = Object.keys(ENV)
  .filter((name) => name.startsWith('LIVE_KEY'))
  .map((name) => env(name))
  .filter((value): value is string => value != null);

function redact(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('<redacted>');
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>')
    .replace(/(Bearer\s+)[^\s"',]+/gi, '$1<redacted>')
    .replace(
      /("(?:access_token|refresh_token|id_token|token|authorization)"\s*:\s*")[^"]*/gi,
      '$1<redacted>',
    )
    .replace(/([?&](?:token|code|state|signature|sig)=)[^&\s"]+/gi, '$1<redacted>');
}

function debug(message: string): void {
  if (verbose) console.log(`    · ${redact(message)}`);
}

function truncate(text: string, max = 300): string {
  const flat = redact(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Send {
  method?: string;
  path: string;
  key?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Read the reply as SSE. */
  sse?: boolean;
  signal?: AbortSignal;
  /** Called with each SSE event as it arrives. */
  onEvent?: (event: unknown) => void;
  origin?: string;
  timeout?: number;
}

async function send(options: Send): Promise<Reply> {
  const started = performance.now();
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
  if (options.key != null) headers.Authorization = `Bearer ${options.key}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const url = `${options.origin ?? api}${options.path}`;
  const shown = {
    ...headers,
    ...(headers.Authorization ? { Authorization: 'Bearer <redacted>' } : {}),
  };
  debug(`${options.method ?? 'GET'} ${url} ${JSON.stringify(shown)}`);
  const timeout = AbortSignal.timeout(options.timeout ?? timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(url, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal,
  });
  const events: unknown[] = [];
  let text = '';
  const type = response.headers.get('content-type') ?? '';
  if (options.sse && type.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      text += chunk;
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          let event: unknown = data;
          if (data !== '[DONE]') {
            try {
              event = JSON.parse(data);
            } catch {
              event = data;
            }
          }
          events.push(event);
          options.onEvent?.(event);
        }
        index = buffer.indexOf('\n');
      }
    }
  } else {
    text = await response.text();
  }
  let json: unknown;
  try {
    json = text && !type.includes('text/event-stream') ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const ms = performance.now() - started;
  debug(`→ ${response.status} in ${Math.round(ms)} ms: ${truncate(text, 200)}`);
  return { status: response.status, headers: response.headers, text, json, events, ms };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function errorCode(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined;
  const error = json.error;
  if (isRecord(error)) {
    const code = error.code ?? error.type;
    return typeof code === 'string' ? code : undefined;
  }
  return typeof error === 'string' ? error : undefined;
}

function pass(reply: Reply, note?: string): Result {
  return { outcome: 'pass', status: reply.status, note };
}

function fail(reply: Reply | undefined, note: string): Result {
  return {
    outcome: 'fail',
    status: reply?.status,
    code: reply ? errorCode(reply.json) : undefined,
    note,
    body: reply ? truncate(reply.text) : undefined,
  };
}

function skip(note: string): Result {
  return { outcome: 'skipped', note };
}

/** Assistant text of a non-streamed chat completion. */
function chatText(json: unknown): string | undefined {
  if (!isRecord(json) || json.object !== 'chat.completion' || !Array.isArray(json.choices))
    return undefined;
  const choice = json.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) return undefined;
  const content = choice.message.content;
  return typeof content === 'string' ? content : undefined;
}

/** Assistant text of a streamed chat completion, or undefined when the stream is malformed. */
function chatStreamText(events: unknown[]): string | undefined {
  if (events.at(-1) !== '[DONE]') return undefined;
  let text = '';
  for (const event of events) {
    if (!isRecord(event) || event.object !== 'chat.completion.chunk') continue;
    const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
    const content = isRecord(choice) && isRecord(choice.delta) ? choice.delta.content : undefined;
    if (typeof content === 'string') text += content;
  }
  return text;
}

/** Output items of a Responses object. */
function responseItems(json: unknown): Record<string, unknown>[] {
  if (!isRecord(json) || !Array.isArray(json.output)) return [];
  return json.output.filter(isRecord);
}

/** Assistant text of a Responses object. */
function responseText(json: unknown): string {
  let text = '';
  for (const item of responseItems(json)) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string')
        text += part.text;
    }
  }
  return text;
}

/** Names of the tools a Responses object says the agent called. */
function toolCalls(json: unknown): string[] {
  return responseItems(json)
    .filter((item) => item.type === 'function_call' && typeof item.name === 'string')
    .map((item) => String(item.name));
}

/** The final Response object carried by a streamed Responses reply. */
function streamedResponse(events: unknown[]): Record<string, unknown> | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (
      isRecord(event) &&
      (event.type === 'response.completed' ||
        event.type === 'response.failed' ||
        event.type === 'response.incomplete') &&
      isRecord(event.response)
    )
      return event.response;
  }
  return undefined;
}

const KEY = env('LIVE_KEY') ?? '';
const say = (marker: string) => `Reply with exactly the word ${marker} and nothing else.`;

function chatBody(agent: string, content: string, stream: boolean): Record<string, unknown> {
  return { model: agent, stream, messages: [{ role: 'user', content }] };
}

function responsesBody(agent: string, input: string, extra: Record<string, unknown> = {}) {
  return { model: agent, input, ...extra };
}

/** Public terminal statuses of a Response; a paused run stays `in_progress` with `required_action`. */
const TERMINAL = new Set(['completed', 'failed', 'incomplete', 'cancelled']);

/** Polls a background response until it leaves `queued`/`in_progress`, or the deadline. */
async function poll(
  id: string,
  options: {
    key?: string;
    origin?: string;
    until?: (json: Record<string, unknown>) => boolean;
    deadline?: number;
  } = {},
): Promise<Reply> {
  const deadline = options.deadline ?? Date.now() + timeoutMs;
  let reply: Reply;
  for (;;) {
    reply = await send({
      path: `/responses/${encodeURIComponent(id)}`,
      key: options.key ?? KEY,
      origin: options.origin,
    });
    const json = reply.json;
    if (reply.status !== 200 || !isRecord(json)) return reply;
    const done = options.until ? options.until(json) : TERMINAL.has(String(json.status));
    if (done || Date.now() > deadline) return reply;
    await sleep(2000);
  }
}

/** Background cases need the deployment to accept `background: true`. */
function backgroundBlocked(): string | undefined {
  return env('LIVE_BACKGROUND') === '1'
    ? undefined
    : 'background Responses not enabled here (set LIVE_BACKGROUND=1 when remoteApi.background.enabled is on)';
}

/* ------------------------------------------------------------------------------------------ */
/* Row 1: agent with no tools, on each entry point                                             */
/* ------------------------------------------------------------------------------------------ */

async function chatCase(agent: string, stream: boolean, key = KEY): Promise<Result> {
  const marker = `LIVE${nonce.toUpperCase()}`;
  const reply = await send({
    method: 'POST',
    path: '/chat/completions',
    key,
    body: chatBody(agent, say(marker), stream),
    sse: stream,
  });
  if (reply.status !== 200) return fail(reply, 'expected 200');
  const text = stream ? chatStreamText(reply.events) : chatText(reply.json);
  if (text == null)
    return fail(reply, stream ? 'stream did not end with [DONE] chunks' : 'not a chat.completion');
  if (!text.includes(marker)) return fail(reply, `answer lacks ${marker}: ${truncate(text, 80)}`);
  return pass(reply);
}

async function responsesCase(agent: string, stream: boolean, key = KEY): Promise<Result> {
  const marker = `LIVE${nonce.toUpperCase()}`;
  const reply = await send({
    method: 'POST',
    path: '/responses',
    key,
    body: responsesBody(agent, say(marker), { stream }),
    sse: stream,
  });
  if (reply.status !== 200) return fail(reply, 'expected 200');
  const response = stream ? streamedResponse(reply.events) : reply.json;
  if (!isRecord(response) || response.object !== 'response')
    return fail(reply, stream ? 'no response.completed event' : 'not a response object');
  if (response.status !== 'completed') return fail(reply, `status ${String(response.status)}`);
  if (!responseText(response).includes(marker)) return fail(reply, `answer lacks ${marker}`);
  return pass(reply, String(response.id));
}

async function backgroundCase(
  agent: string,
  input: string,
  check?: (json: Record<string, unknown>) => string | undefined,
): Promise<Result> {
  const created = await send({
    method: 'POST',
    path: '/responses',
    key: KEY,
    body: responsesBody(agent, input, { background: true }),
  });
  if (created.status !== 202) return fail(created, 'expected 202 for background create');
  const json = created.json;
  if (!isRecord(json) || typeof json.id !== 'string') return fail(created, 'no response id');
  if (json.status !== 'queued' && json.status !== 'in_progress')
    return fail(created, `create status ${String(json.status)}`);
  const final = await poll(json.id);
  if (final.status !== 200 || !isRecord(final.json)) return fail(final, 'poll failed');
  if (final.json.status !== 'completed') return fail(final, `ended ${String(final.json.status)}`);
  const problem = check?.(final.json);
  if (problem) return fail(final, problem);
  return { outcome: 'pass', status: created.status, note: `${json.id} completed` };
}

async function eventCase(agent: string): Promise<{ result: Result; id?: string }> {
  const reply = await send({
    method: 'POST',
    path: '/events',
    key: KEY,
    headers: { 'Idempotency-Key': `live-${nonce}-${Date.now()}` },
    body: {
      mode: 'fire',
      target: { agentId: agent },
      input: say(`LIVE${nonce.toUpperCase()}`),
      event: {
        id: `live-${nonce}-${Date.now()}`,
        type: 'live_test.ping',
        occurredAt: Date.now(),
        source: { id: 'live-test', type: 'live_test' },
      },
    },
  });
  if (reply.status !== 202) return { result: fail(reply, 'expected 202') };
  const json = reply.json;
  if (!isRecord(json) || typeof json.id !== 'string')
    return { result: fail(reply, 'no delivery id') };
  const id = json.id;
  const deadline = Date.now() + timeoutMs;
  let last: Reply = reply;
  for (;;) {
    last = await send({ path: `/events/${encodeURIComponent(id)}`, key: KEY });
    if (last.status !== 200 || !isRecord(last.json))
      return { result: fail(last, 'GET /events/:id failed'), id };
    const status = last.json.status;
    if (status === 'succeeded') return { result: pass(reply, `delivery ${id} succeeded`), id };
    if (status === 'dead' || status === 'failed' || status === 'cancelled')
      return { result: fail(last, `delivery ${String(status)}`), id };
    if (Date.now() > deadline)
      return { result: fail(last, `delivery still ${String(status)}`), id };
    await sleep(2000);
  }
}

/** The delivery reports how the run it started ended, in `run`. */
async function eventOutcomeCase(agent: string): Promise<Result> {
  const { result, id } = await eventCase(agent);
  if (result.outcome !== 'pass' || id == null) return result;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await send({ path: `/events/${encodeURIComponent(id)}`, key: KEY });
    const run = isRecord(reply.json) ? reply.json.run : undefined;
    if (!isRecord(run)) return fail(reply, 'no `run` on the delivery');
    if (run.status === 'succeeded') return pass(reply, `run succeeded`);
    if (run.status === 'failed' || run.status === 'cancelled')
      return fail(reply, `run ${String(run.status)} (${String(run.reason)})`);
    if (Date.now() > deadline) return fail(reply, `run still ${String(run.status)}`);
    await sleep(2000);
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Rows 2, 3, 9: an agent's tool runs                                                          */
/* ------------------------------------------------------------------------------------------ */

/**
 * Runs the agent through foreground Responses (the only entry point whose output lists tool
 * calls) and checks it called a tool, optionally one whose name includes `tool`.
 */
async function toolCase(
  agent: string,
  prompt: string,
  tool?: string | string[],
  key = KEY,
): Promise<Result> {
  const reply = await send({
    method: 'POST',
    path: '/responses',
    key,
    body: responsesBody(agent, prompt),
  });
  if (reply.status !== 200) return fail(reply, 'expected 200');
  if (!isRecord(reply.json) || reply.json.status !== 'completed')
    return fail(reply, `status ${isRecord(reply.json) ? String(reply.json.status) : '?'}`);
  const calls = toolCalls(reply.json);
  if (calls.length === 0) return fail(reply, 'the agent called no tool');
  const names = tool == null ? [] : [tool].flat();
  const items = responseItems(reply.json);
  const wanted = items.filter(
    (item) =>
      item.type === 'function_call' &&
      (names.length === 0 || names.some((part) => String(item.name).includes(part))),
  );
  if (wanted.length === 0)
    return fail(reply, `no call to ${names.join(' or ')}; called ${calls.join(', ')}`);
  const ids = new Set(wanted.map((item) => item.call_id));
  const outputs = items.filter(
    (item) => item.type === 'function_call_output' && ids.has(item.call_id),
  );
  if (outputs.length === 0) return fail(reply, 'the tool calls have no outputs');
  // A failed tool still answers, with its error as the output (`Error: …`).
  const succeeded = outputs.filter((item) => !toolFailed(String(item.output ?? '')));
  if (succeeded.length === 0)
    return fail(reply, `the tool failed: ${truncate(String(outputs[0].output ?? ''), 160)}`);
  return {
    ...pass(reply, `called ${[...new Set(calls)].join(', ')}`),
    answer: responseText(reply.json),
    output: succeeded.map((item) => String(item.output ?? '')).join('\n'),
  };
}

/** A tool's output that reports its own failure, as LibreChat words tool errors. */
function toolFailed(output: string): boolean {
  return /^\s*error\b/i.test(output);
}

/** The `mcp` entries naming servers that need a sign-in, from a body or a chunk. */
function reauth(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value) || !Array.isArray(value.mcp)) return [];
  return value.mcp.filter(isRecord).filter((entry) => entry.status === 'mcp_reauth_required');
}

/**
 * Default key: the run goes on without the server, and the response's top-level `mcp`
 * names it as `mcp_reauth_required`, `skipped: true` (the first chunk when streamed).
 */
async function omissionCase(
  agent: string,
  entry: 'chat' | 'chat.stream' | 'responses',
): Promise<Result> {
  const stream = entry === 'chat.stream';
  const reply = await send({
    method: 'POST',
    path: entry === 'responses' ? '/responses' : '/chat/completions',
    key: KEY,
    body:
      entry === 'responses' ? responsesBody(agent, say('OK')) : chatBody(agent, say('OK'), stream),
    sse: stream,
  });
  if (reply.status !== 200) return fail(reply, 'expected 200 (the run goes on without the server)');
  const source = stream
    ? reply.events.find((event) => isRecord(event) && Array.isArray(event.mcp))
    : reply.json;
  const entries = reauth(source);
  if (entries.length === 0) return fail(reply, 'no `mcp` entry with status mcp_reauth_required');
  if (entries.some((item) => item.skipped !== true))
    return fail(reply, '`mcp` entry not marked skipped');
  if (
    stream &&
    reply.events.findIndex((event) => isRecord(event) && Array.isArray(event.mcp)) !== 0
  )
    return fail(reply, '`mcp` not on the first chunk');
  return pass(
    reply,
    `mcp: ${entries.map((item) => String(item.server)).join(', ')} mcp_reauth_required`,
  );
}

/**
 * A key's event run names the server it went without in `run.mcp`. An event run
 * may instead wait for the owner's sign-in, which shows as `run.status: paused`.
 */
async function omissionEventCase(agent: string): Promise<Result> {
  const { result, id } = await eventCase(agent);
  if (result.outcome !== 'pass' || id == null) return result;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await send({ path: `/events/${encodeURIComponent(id)}`, key: KEY });
    const run = isRecord(reply.json) ? reply.json.run : undefined;
    if (!isRecord(run)) return fail(reply, 'no `run` on the delivery');
    const entries = reauth(run);
    if (entries.length > 0)
      return pass(
        reply,
        `run ${String(run.status)}; run.mcp: ${entries.map((item) => String(item.server)).join(', ')} mcp_reauth_required`,
      );
    if (run.status === 'paused') return pass(reply, 'run paused waiting for the owner to sign in');
    if (run.status !== 'running')
      return fail(reply, `run ${String(run.status)} without run.mcp naming the server`);
    if (Date.now() > deadline)
      return fail(
        reply,
        `run still running after ${timeoutMs / 1000} s, neither paused nor naming the server in run.mcp`,
      );
    await sleep(2000);
  }
}

/** Strict key: the run is refused before it starts, `mcp` beside `error`. */
async function strictCase(agent: string): Promise<Result> {
  const reply = await send({
    method: 'POST',
    path: '/chat/completions',
    key: A('LIVE_KEY_STRICT'),
    body: chatBody(agent, say('NO'), false),
  });
  if (reply.status !== 400) return fail(reply, 'expected 400');
  if (errorCode(reply.json) !== 'mcp_reauth_required')
    return fail(reply, 'expected code mcp_reauth_required');
  if (reauth(reply.json).length === 0) return fail(reply, 'no `mcp` beside the error');
  return {
    outcome: 'pass',
    status: 400,
    code: 'mcp_reauth_required',
    note: 'refused before the run',
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Row 4: a tool that requires approval                                                        */
/* ------------------------------------------------------------------------------------------ */

/** Refusal codes that come from tool approval or MCP consent, not from the key or the agent. */
const APPROVAL_REFUSALS = ['mcp_permission_denied', 'consent_missing', 'consent_forbidden'];

const APPROVAL_PROMPT =
  'Call your tool once now with any valid arguments, then reply with one sentence about the result.';

/** Foreground: the tool must not run; the model is told it was denied, or the run is refused. */
async function approvalForegroundCase(agent: string): Promise<Result> {
  const reply = await send({
    method: 'POST',
    path: '/responses',
    key: KEY,
    body: responsesBody(agent, APPROVAL_PROMPT),
  });
  if (reply.status !== 200) {
    // Only a refusal for the approval itself shows the restriction; a bad key, a missing agent
    // or a spent limit says nothing about it.
    const code = errorCode(reply.json);
    return code != null && APPROVAL_REFUSALS.includes(code)
      ? { outcome: 'pass', status: reply.status, code, note: `refused: ${code}` }
      : fail(reply, 'refused for a reason other than the approval');
  }
  const outputs = responseItems(reply.json)
    .filter((item) => item.type === 'function_call_output')
    .map((item) => String(item.output ?? ''));
  if (outputs.length === 0)
    return { outcome: 'pass', status: 200, note: 'no tool output (model did not run the tool)' };
  const denied = outputs.every((output) =>
    /blocked|denied|approval|not approved|requires? (?:human )?(?:review|approval)|cannot be (?:approved|reviewed)/i.test(
      output,
    ),
  );
  return denied
    ? pass(reply, `tool output says denied: ${truncate(outputs[0], 100)}`)
    : fail(reply, `tool appears to have run: ${truncate(outputs[0], 120)}`);
}

/** Background: the run pauses; the owner approves in a browser; the run finishes. */
async function approvalBackgroundCase(agent: string): Promise<Result> {
  const created = await send({
    method: 'POST',
    path: '/responses',
    key: KEY,
    body: responsesBody(agent, APPROVAL_PROMPT, { background: true }),
  });
  if (created.status !== 202) return fail(created, 'expected 202');
  const id = isRecord(created.json) ? created.json.id : undefined;
  if (typeof id !== 'string') return fail(created, 'no response id');
  const paused = await poll(id, {
    until: (json) => isRecord(json.required_action) || TERMINAL.has(String(json.status)),
  });
  if (!isRecord(paused.json) || !isRecord(paused.json.required_action))
    return fail(
      paused,
      `expected a pause with required_action, got ${isRecord(paused.json) ? String(paused.json.status) : paused.status}`,
    );
  const action = paused.json.required_action;
  if (action.type !== 'librechat_review' || action.kind !== 'tool_approval')
    return fail(paused, `unexpected required_action ${String(action.type)}/${String(action.kind)}`);
  const link = typeof action.review_url === 'string' ? action.review_url : undefined;
  const waitMs = num('LIVE_APPROVAL_WAIT_SECONDS', 600) * 1000;
  console.log('');
  console.log('    ┌ Approval needed ─────────────────────────────────────────────');
  console.log(`    │ Response ${id} is waiting for the key owner's approval.`);
  console.log(
    link
      ? `    │ Open this link signed in as the key owner and approve the tool call:\n    │   ${link}`
      : `    │ Open LibreChat signed in as the key owner and approve the pending tool call.\n    │   required_action: ${truncate(JSON.stringify(action), 200)}`,
  );
  console.log(`    │ Waiting up to ${Math.round(waitMs / 1000)} s…`);
  console.log('    └──────────────────────────────────────────────────────────────');
  const final = await poll(id, { deadline: Date.now() + waitMs });
  if (!isRecord(final.json)) return fail(final, 'poll failed');
  if (!TERMINAL.has(String(final.json.status)))
    return fail(final, 'not approved before the timeout');
  if (final.json.status !== 'completed') return fail(final, `ended ${String(final.json.status)}`);
  return { outcome: 'pass', status: created.status, note: `${id} paused, approved, completed` };
}

/* ------------------------------------------------------------------------------------------ */
/* Row 5: keys that must be refused                                                            */
/* ------------------------------------------------------------------------------------------ */

async function refusedCase(
  key: string,
  agent: string,
  expected: number[],
  codes: string[],
): Promise<Result> {
  const reply = await send({
    method: 'POST',
    path: '/chat/completions',
    key,
    body: chatBody(agent, say('NO'), false),
  });
  const code = errorCode(reply.json);
  if (!expected.includes(reply.status)) return fail(reply, `expected ${expected.join('/')}`);
  if (codes.length > 0 && (code == null || !codes.includes(code)))
    return fail(reply, `expected code ${codes.join('/')}`);
  return { outcome: 'pass', status: reply.status, code, note: code };
}

/* ------------------------------------------------------------------------------------------ */
/* Row 6: rate limit, concurrency limit, empty balance                                         */
/* ------------------------------------------------------------------------------------------ */

/**
 * Sends runs for an agent id that does not exist: the rate limiters count a request before the
 * agent permission check refuses it, so no model is called. Stops at the first 429.
 */
async function rateCase(): Promise<Result> {
  const max = num('LIVE_RATE_MAX', 40);
  const agent = `agent_live_rate_${nonce}`;
  for (let index = 1; index <= max + 1; index++) {
    const reply = await send({
      method: 'POST',
      path: '/chat/completions',
      key: KEY,
      body: chatBody(agent, 'x', false),
      timeout: 30_000,
    });
    if (reply.status === 429) {
      const retry = reply.headers.get('retry-after');
      if (!retry || !(Number(retry) > 0)) return fail(reply, '429 without a positive Retry-After');
      const code = errorCode(reply.json);
      if (code !== 'rate_limit_exceeded') return fail(reply, 'expected code rate_limit_exceeded');
      return {
        outcome: 'pass',
        status: 429,
        code,
        note: `429 on request ${index} of ≤${max + 1}, Retry-After ${retry}s; runs are refused until it passes`,
      };
    }
    // An unknown agent is refused 404 model_not_found after the limiters counted it.
    if (reply.status !== 404) return fail(reply, `request ${index}: expected 404 until the limit`);
  }
  return { outcome: 'fail', note: `no 429 after ${max + 1} requests (is LIVE_RATE_MAX right?)` };
}

/**
 * Holds as many streamed runs open as the limit allows, then checks one more is refused with
 * `concurrent_runs_exceeded`, then drops them all and checks a slot comes back.
 */
async function concurrencyCase(agent: string): Promise<Result> {
  const max = num('LIVE_CONCURRENT_MAX', 10);
  const controller = new AbortController();
  const prompt = 'Count from 1 to 1500, one number per line, with no other text.';
  const admitted: Promise<boolean>[] = [];
  const pending: Promise<unknown>[] = [];
  let ended = 0;
  for (let index = 0; index < max; index++) {
    let resolve!: (value: boolean) => void;
    admitted.push(new Promise<boolean>((done) => (resolve = done)));
    pending.push(
      send({
        method: 'POST',
        path: '/chat/completions',
        key: KEY,
        body: chatBody(agent, prompt, true),
        sse: true,
        signal: controller.signal,
        // Uncompressed, so each run's first event arrives while it is still running.
        headers: { 'Accept-Encoding': 'identity' },
        onEvent: () => resolve(true),
      })
        .then((reply) => resolve(reply.status === 200))
        .catch(() => resolve(false))
        .finally(() => ended++),
    );
  }
  try {
    const opened = await Promise.race([Promise.all(admitted), sleep(60_000).then(() => undefined)]);
    if (!opened)
      return { outcome: 'fail', note: `the ${max} held runs did not all start within 60 s` };
    const refused = opened.filter((ok) => !ok).length;
    if (refused > 0)
      return {
        outcome: 'fail',
        note: `${refused} of ${max} held runs were refused (another run in flight?)`,
      };
    if (ended > 0)
      return { outcome: 'fail', note: `${ended} held runs ended before run ${max + 1} was sent` };
    const extra = await send({
      method: 'POST',
      path: '/chat/completions',
      key: KEY,
      body: chatBody(agent, say('NO'), false),
    });
    if (extra.status !== 429) {
      const note = ended > 0 ? ` (${ended} held runs had ended by then)` : '';
      return fail(extra, `run ${max + 1} was not refused${note}`);
    }
    if (errorCode(extra.json) !== 'concurrent_runs_exceeded')
      return fail(extra, 'expected code concurrent_runs_exceeded');
    if (!extra.headers.get('retry-after')) return fail(extra, 'no Retry-After');
    controller.abort();
    await Promise.allSettled(pending);
    // Disconnected runs give their slots back; a new run must be admitted soon after.
    const deadline = Date.now() + 30_000;
    let after: Reply;
    do {
      await sleep(2000);
      after = await send({
        method: 'POST',
        path: '/chat/completions',
        key: KEY,
        body: chatBody(agent, say('OK'), false),
      });
    } while (after.status === 429 && Date.now() < deadline);
    if (after.status !== 200)
      return fail(after, 'no slot came back after the held runs disconnected');
    return {
      outcome: 'pass',
      status: 429,
      code: 'concurrent_runs_exceeded',
      note: `run ${max + 1} refused; slots freed on disconnect`,
    };
  } finally {
    controller.abort();
  }
}

async function balanceCase(
  key: string,
  agent: string,
  entry: 'chat' | 'responses' | 'background' | 'events',
): Promise<Result> {
  let reply: Reply;
  if (entry === 'events') {
    // The event is accepted and the run it starts is refused: `run` says so, or, when no run
    // starts, the delivery ends with the code itself.
    reply = await send({
      method: 'POST',
      path: '/events',
      key,
      headers: { 'Idempotency-Key': `live-${nonce}-bal-${Date.now()}` },
      body: {
        mode: 'fire',
        target: { agentId: agent },
        input: say('NO'),
        event: {
          id: `live-${nonce}-bal`,
          type: 'live_test.ping',
          occurredAt: Date.now(),
          source: { id: 'live-test', type: 'live_test' },
        },
      },
    });
    if (reply.status !== 202) return fail(reply, 'expected 202');
    const id = isRecord(reply.json) ? String(reply.json.id) : '';
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await send({ path: `/events/${encodeURIComponent(id)}`, key });
      const run = isRecord(state.json) ? state.json.run : undefined;
      // Refused before a run starts: the delivery itself ends with the code and no `run`.
      const error = isRecord(state.json) ? state.json.error : undefined;
      if (isRecord(state.json) && state.json.status === 'dead' && run == null) {
        return isRecord(error) && error.code === 'insufficient_quota'
          ? pass(state, 'delivery dead before a run: insufficient_quota')
          : fail(state, `delivery dead: ${isRecord(error) ? String(error.code) : '?'}`);
      }
      if (isRecord(run) && run.status !== 'running' && run.status !== 'paused') {
        return run.status === 'failed' && run.reason === 'insufficient_quota'
          ? pass(state, 'run failed: insufficient_quota')
          : fail(state, `run ${String(run.status)} (reason ${String(run.reason ?? 'none')})`);
      }
      if (Date.now() > deadline) return fail(state, 'run outcome not reported');
      await sleep(2000);
    }
  }
  const body =
    entry === 'chat'
      ? chatBody(agent, say('NO'), false)
      : responsesBody(agent, say('NO'), entry === 'background' ? { background: true } : {});
  reply = await send({
    method: 'POST',
    path: entry === 'chat' ? '/chat/completions' : '/responses',
    key,
    body,
  });
  if (reply.status !== 429) return fail(reply, 'expected 429');
  const error = isRecord(reply.json) ? reply.json.error : undefined;
  if (!isRecord(error) || error.type !== 'insufficient_quota')
    return fail(reply, 'expected type insufficient_quota');
  return { outcome: 'pass', status: 429, code: 'insufficient_quota' };
}

/* ------------------------------------------------------------------------------------------ */
/* Row 7: a run of several minutes                                                             */
/* ------------------------------------------------------------------------------------------ */

function longPrompt(seconds: number): string {
  // About 4 lines a second at 30 tokens a second; faster models need more lines, which
  // LIVE_LONG_LINES sets directly. Digits, not words: models write a plain count out in full.
  const lines = num('LIVE_LONG_LINES', Math.max(400, seconds * 4));
  return `Count from 1 to ${lines}, one number per line, with no other text. Do not stop early, skip numbers or summarize.`;
}

async function longStreamCase(agent: string): Promise<Result> {
  const least = num('LIVE_LONG_SECONDS', 180) * 1000;
  let gap = 0;
  let last = performance.now();
  const reply = await send({
    method: 'POST',
    path: '/chat/completions',
    key: KEY,
    body: chatBody(agent, longPrompt(least / 1000), true),
    sse: true,
    timeout: least * 4,
    onEvent: () => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
    },
  });
  if (reply.status !== 200) return fail(reply, 'expected 200');
  const text = chatStreamText(reply.events);
  if (text == null) return fail(reply, 'stream did not end with [DONE] (cut by a proxy?)');
  if (reply.ms < least) {
    const finish = reply.events
      .filter(isRecord)
      .map((event) => (Array.isArray(event.choices) ? event.choices[0] : undefined))
      .find((choice) => isRecord(choice) && choice.finish_reason != null);
    const reason = isRecord(finish) ? String(finish.finish_reason) : '?';
    return {
      outcome: 'fail',
      status: 200,
      note: `the answer ended after ${Math.round(reply.ms / 1000)} s (finish_reason ${reason}, ${text.split('\n').length} lines), under ${least / 1000} s; raise LIVE_LONG_LINES`,
    };
  }
  const most = num('LIVE_MAX_GAP_SECONDS', 30) * 1000;
  if (gap > most)
    return {
      outcome: 'fail',
      status: 200,
      note: `silent for ${Math.round(gap / 1000)} s between events (over ${most / 1000} s): the stream was held back`,
    };
  return pass(
    reply,
    `${Math.round(reply.ms / 1000)} s streamed, longest gap ${Math.round(gap / 1000)} s`,
  );
}

/**
 * A streamed answer must arrive as it is written, also to a client that accepts gzip (as the
 * OpenAI SDKs do): its first content must come well before its end.
 */
/** Whether an SSE event carries answer text: a chat content delta or a Responses text delta. */
function hasContent(event: unknown): boolean {
  if (!isRecord(event)) return false;
  if (event.type === 'response.output_text.delta')
    return typeof event.delta === 'string' && event.delta !== '';
  const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
  const content = isRecord(choice) && isRecord(choice.delta) ? choice.delta.content : undefined;
  return typeof content === 'string' && content !== '';
}

async function incrementalCase(agent: string, path: '/chat/completions' | '/responses') {
  const started = performance.now();
  let first: number | undefined;
  const prompt =
    'Write the numbers from 1 to 300 in English words, one per line, with no other text.';
  const body =
    path === '/responses'
      ? responsesBody(agent, prompt, { stream: true })
      : chatBody(agent, prompt, true);
  const reply = await send({
    method: 'POST',
    path,
    key: KEY,
    body,
    sse: true,
    headers: { 'Accept-Encoding': 'gzip, deflate' },
    onEvent: (event) => {
      if (first == null && hasContent(event)) first = performance.now() - started;
    },
  });
  if (reply.status !== 200) return fail(reply, 'expected 200');
  const encoding = reply.headers.get('content-encoding') ?? 'none';
  const total = reply.ms;
  const ended =
    path === '/responses'
      ? streamedResponse(reply.events)?.status === 'completed'
      : chatStreamText(reply.events) != null;
  if (!ended) return fail(reply, 'the stream did not end with a completed answer');
  if (first == null) return fail(reply, 'no answer text in the stream');
  if (first > total * 0.5)
    return {
      outcome: 'fail' as const,
      status: 200,
      note: `first text of ${reply.events.length} events at ${(first / 1000).toFixed(1)} s of ${(total / 1000).toFixed(1)} s (Content-Encoding: ${encoding}): held back until the end`,
    };
  return pass(
    reply,
    `first text at ${(first / 1000).toFixed(1)} s of ${(total / 1000).toFixed(1)} s (Content-Encoding: ${encoding})`,
  );
}

async function longBackgroundCase(agent: string): Promise<Result> {
  const least = num('LIVE_LONG_SECONDS', 180) * 1000;
  const started = performance.now();
  const created = await send({
    method: 'POST',
    path: '/responses',
    key: KEY,
    body: responsesBody(agent, longPrompt(least / 1000), { background: true }),
  });
  if (created.status !== 202) return fail(created, 'expected 202');
  const id = isRecord(created.json) ? created.json.id : undefined;
  if (typeof id !== 'string') return fail(created, 'no response id');
  const final = await poll(id, { deadline: Date.now() + least * 4 });
  const ms = performance.now() - started;
  if (!isRecord(final.json) || final.json.status !== 'completed')
    return fail(final, `ended ${isRecord(final.json) ? String(final.json.status) : final.status}`);
  if (ms < least)
    return {
      outcome: 'fail',
      status: 200,
      note: `run took ${Math.round(ms / 1000)} s, under ${least / 1000} s`,
    };
  return {
    outcome: 'pass',
    status: created.status,
    note: `${id} completed after ${Math.round(ms / 1000)} s`,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Row 8: a background run polled from a different replica                                     */
/* ------------------------------------------------------------------------------------------ */

async function replicaCase(agent: string): Promise<Result> {
  const origins = (env('LIVE_REPLICA_URLS') ?? '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean)
    .map((origin) => `${origin}/api/agents/v1`);
  const [first, second] = origins;
  const created = await send({
    method: 'POST',
    path: '/responses',
    key: KEY,
    origin: first,
    body: responsesBody(agent, say(`LIVE${nonce.toUpperCase()}`), { background: true }),
  });
  if (created.status !== 202) return fail(created, 'expected 202');
  const id = isRecord(created.json) ? created.json.id : undefined;
  if (typeof id !== 'string') return fail(created, 'no response id');
  const final = await poll(id, { origin: second });
  if (!isRecord(final.json) || final.json.status !== 'completed')
    return fail(
      final,
      `polled from the second replica: ${isRecord(final.json) ? String(final.json.status) : final.status}`,
    );
  return {
    outcome: 'pass',
    status: created.status,
    note: `${id} created on one replica, completed when polled on another`,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The matrix                                                                                  */
/* ------------------------------------------------------------------------------------------ */

const A = (name: string) => env(name) ?? '';
/** The agent the empty-balance key's owner can use. */
const emptyAgent = () => env('LIVE_AGENT_EMPTY') ?? A('LIVE_AGENT');

const cases: Case[] = [
  {
    id: '1.chat',
    title: 'no tools · chat completions',
    plan: 'POST /chat/completions stream:false → 200 chat.completion whose text has the marker',
    needs: ['LIVE_AGENT'],
    run: () => chatCase(A('LIVE_AGENT'), false),
  },
  {
    id: '1.chat.stream',
    title: 'no tools · chat completions, streamed',
    plan: 'POST /chat/completions stream:true → 200 SSE chat.completion.chunk…, [DONE]; text has the marker',
    needs: ['LIVE_AGENT'],
    run: () => chatCase(A('LIVE_AGENT'), true),
  },
  {
    id: '1.responses',
    title: 'no tools · Responses',
    plan: 'POST /responses → 200 response, status completed, output_text has the marker',
    needs: ['LIVE_AGENT'],
    run: () => responsesCase(A('LIVE_AGENT'), false),
  },
  {
    id: '1.responses.stream',
    title: 'no tools · Responses, streamed',
    plan: 'POST /responses stream:true → 200 SSE ending in response.completed with the marker',
    needs: ['LIVE_AGENT'],
    run: () => responsesCase(A('LIVE_AGENT'), true),
  },
  {
    id: '1.background',
    title: 'no tools · background Responses',
    plan: 'POST /responses background:true → 202 queued; GET /responses/:id until completed with the marker',
    needs: ['LIVE_AGENT'],
    blocked: backgroundBlocked,
    run: () =>
      backgroundCase(A('LIVE_AGENT'), say(`LIVE${nonce.toUpperCase()}`), (json) =>
        responseText(json).includes(`LIVE${nonce.toUpperCase()}`)
          ? undefined
          : 'answer lacks the marker',
      ),
  },
  {
    id: '1.events',
    title: 'no tools · event',
    plan: 'POST /events mode:fire → 202 {id,status}; GET /events/:id until succeeded (= run admitted)',
    needs: ['LIVE_AGENT'],
    run: async () => (await eventCase(A('LIVE_AGENT'))).result,
  },
  {
    id: '1.events.outcome',
    title: 'no tools · event reports the run outcome',
    plan: 'as 1.events, then GET /events/:id until run.status is succeeded',
    needs: ['LIVE_AGENT'],
    run: () => eventOutcomeCase(A('LIVE_AGENT')),
  },
  {
    id: '2.headers',
    title: 'MCP · fixed headers',
    plan: 'POST /responses asking the agent to use its tool → 200 completed with a function_call and its output',
    needs: ['LIVE_AGENT_HEADERS'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_HEADERS'),
        'Use one of your tools once now with any valid arguments, then reply in one sentence.',
      ),
  },
  {
    id: '2.uservars',
    title: 'MCP · saved user values',
    plan: 'as 2.headers, with an agent whose MCP server reads values the owner saved',
    needs: ['LIVE_AGENT_USERVARS'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_USERVARS'),
        'Use one of your tools once now with any valid arguments, then reply in one sentence.',
      ),
  },
  {
    id: '2.oauth',
    title: 'MCP · stored OAuth login that refreshes',
    plan: "as 2.headers, with an agent whose MCP server uses the owner's stored OAuth login",
    needs: ['LIVE_AGENT_OAUTH'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_OAUTH'),
        'Use one of your tools once now with any valid arguments, then reply in one sentence.',
      ),
  },
  {
    id: '2.signin',
    title: 'MCP · needs a new sign-in · chat completions',
    plan: 'POST /chat/completions → 200; top-level mcp[] has {server, status: mcp_reauth_required, skipped: true}',
    needs: ['LIVE_AGENT_SIGNIN'],
    run: () => omissionCase(A('LIVE_AGENT_SIGNIN'), 'chat'),
  },
  {
    id: '2.signin.stream',
    title: 'MCP · needs a new sign-in · chat completions, streamed',
    plan: 'POST /chat/completions stream:true → 200; the first chunk carries mcp[] with mcp_reauth_required',
    needs: ['LIVE_AGENT_SIGNIN'],
    run: () => omissionCase(A('LIVE_AGENT_SIGNIN'), 'chat.stream'),
  },
  {
    id: '2.signin.responses',
    title: 'MCP · needs a new sign-in · Responses',
    plan: 'POST /responses → 200; the Response carries mcp[] with mcp_reauth_required',
    needs: ['LIVE_AGENT_SIGNIN'],
    run: () => omissionCase(A('LIVE_AGENT_SIGNIN'), 'responses'),
  },
  {
    id: '2.signin.events',
    title: 'MCP · needs a new sign-in · event',
    plan: 'POST /events → 202; GET /events/:id until run.mcp names the server mcp_reauth_required (or the run pauses for sign-in)',
    needs: ['LIVE_AGENT_SIGNIN'],
    run: () => omissionEventCase(A('LIVE_AGENT_SIGNIN')),
  },
  {
    id: '2.signin.strict',
    title: 'MCP · needs a new sign-in · strict key',
    plan: 'POST /chat/completions with an mcpStrict key → 400 mcp_reauth_required, mcp[] beside error, no run',
    needs: ['LIVE_AGENT_SIGNIN', 'LIVE_KEY_STRICT'],
    run: () => strictCase(A('LIVE_AGENT_SIGNIN')),
  },
  {
    id: '3.code',
    title: 'code execution',
    plan: 'POST /responses asking for 6*7 via code → completed, a function_call to execute_code or bash_tool whose output has 42',
    needs: ['LIVE_AGENT_CODE'],
    run: async () => {
      const result = await toolCase(
        A('LIVE_AGENT_CODE'),
        'Use your code execution tool to compute 6*7 and print it, then reply with the number only.',
        // Code execution runs as `execute_code`, or as `bash_tool` where sessions are stateful.
        ['execute_code', 'bash_tool'],
      );
      if (result.outcome !== 'pass') return result;
      // The tool itself must print 42; a model can answer 42 after the tool failed.
      if (!/\b42\b/.test(result.output ?? ''))
        return {
          outcome: 'fail',
          status: result.status,
          note: `the code tool did not print 42: ${truncate(result.output ?? '', 200)}`,
        };
      return result;
    },
  },
  {
    id: '3.files',
    title: 'file search',
    plan: "POST /responses asking about the agent's files → completed with a file_search call",
    needs: ['LIVE_AGENT_FILES'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_FILES'),
        'Search your files and quote one sentence from them.',
        'file_search',
      ),
  },
  {
    id: '3.web',
    title: 'web search',
    plan: 'POST /responses asking for a current fact → completed with a web_search call',
    needs: ['LIVE_AGENT_WEB'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_WEB'),
        'Search the web for the current version of Node.js LTS and reply in one sentence.',
        'web_search',
      ),
  },
  {
    id: '4.foreground',
    title: 'approval · foreground is refused',
    plan: 'POST /responses asking for the approval tool → the tool does not run (denied output, or refused)',
    needs: ['LIVE_AGENT_APPROVAL'],
    run: () => approvalForegroundCase(A('LIVE_AGENT_APPROVAL')),
  },
  {
    id: '4.background',
    title: 'approval · background pauses, owner approves',
    plan: 'POST /responses background:true → 202; poll until in_progress with required_action librechat_review/tool_approval; prints review_url; waits for the owner; completed',
    needs: ['LIVE_AGENT_APPROVAL'],
    blocked: backgroundBlocked,
    run: () => approvalBackgroundCase(A('LIVE_AGENT_APPROVAL')),
  },
  {
    id: '5.expired',
    title: 'expired key',
    plan: 'POST /chat/completions with the expired key → 401 invalid_api_key',
    needs: ['LIVE_KEY_EXPIRED', 'LIVE_AGENT'],
    run: () => refusedCase(A('LIVE_KEY_EXPIRED'), A('LIVE_AGENT'), [401], ['invalid_api_key']),
  },
  {
    id: '5.deleted',
    title: 'deleted key',
    plan: 'POST /chat/completions with the deleted key → 401 invalid_api_key',
    needs: ['LIVE_KEY_DELETED', 'LIVE_AGENT'],
    run: () => refusedCase(A('LIVE_KEY_DELETED'), A('LIVE_AGENT'), [401], ['invalid_api_key']),
  },
  {
    id: '5.noaccess',
    title: 'owner lost access to the agent',
    plan: 'POST /chat/completions for an agent the owner cannot use → 403 access_denied (or 404 model_not_found), no run',
    needs: ['LIVE_AGENT_DENIED'],
    run: () =>
      refusedCase(KEY, A('LIVE_AGENT_DENIED'), [403, 404], ['access_denied', 'model_not_found']),
  },
  {
    id: '6.concurrency',
    title: 'concurrency limit',
    plan: 'hold LIVE_CONCURRENT_MAX streamed runs open; one more → 429 concurrent_runs_exceeded + Retry-After; drop them; a run is admitted again',
    needs: ['LIVE_AGENT'],
    run: () => concurrencyCase(A('LIVE_AGENT')),
  },
  {
    id: '6.balance.chat',
    title: 'empty balance · chat completions',
    plan: 'POST /chat/completions with the empty-balance key → 429 insufficient_quota',
    needs: ['LIVE_KEY_EMPTY', 'LIVE_AGENT'],
    run: () => balanceCase(A('LIVE_KEY_EMPTY'), emptyAgent(), 'chat'),
  },
  {
    id: '6.balance.responses',
    title: 'empty balance · Responses',
    plan: 'POST /responses with the empty-balance key → 429 insufficient_quota',
    needs: ['LIVE_KEY_EMPTY', 'LIVE_AGENT'],
    run: () => balanceCase(A('LIVE_KEY_EMPTY'), emptyAgent(), 'responses'),
  },
  {
    id: '6.balance.background',
    title: 'empty balance · background Responses',
    plan: 'POST /responses background:true with the empty-balance key → 429 insufficient_quota',
    needs: ['LIVE_KEY_EMPTY', 'LIVE_AGENT'],
    blocked: backgroundBlocked,
    run: () => balanceCase(A('LIVE_KEY_EMPTY'), emptyAgent(), 'background'),
  },
  {
    id: '6.balance.events',
    title: 'empty balance · event',
    plan: 'POST /events with the empty-balance key → 202; GET /events/:id run.status failed, insufficient_quota',
    needs: ['LIVE_KEY_EMPTY', 'LIVE_AGENT'],
    run: () => balanceCase(A('LIVE_KEY_EMPTY'), emptyAgent(), 'events'),
  },
  {
    id: '7.incremental',
    title: 'streamed answers arrive as written (gzip accepted)',
    plan: 'POST /chat/completions stream:true with Accept-Encoding gzip → 200; the first event comes before half the run',
    needs: ['LIVE_AGENT'],
    run: () => incrementalCase(A('LIVE_AGENT'), '/chat/completions'),
  },
  {
    id: '7.incremental.responses',
    title: 'streamed Responses arrive as written (gzip accepted)',
    plan: 'POST /responses stream:true with Accept-Encoding gzip → 200; the first event comes before half the run',
    needs: ['LIVE_AGENT'],
    run: () => incrementalCase(A('LIVE_AGENT'), '/responses'),
  },
  {
    id: '7.stream',
    title: 'long run · streamed',
    plan: 'POST /chat/completions stream:true with a long answer → 200, runs ≥ LIVE_LONG_SECONDS, ends with [DONE], no silence over LIVE_MAX_GAP_SECONDS',
    needs: ['LIVE_AGENT'],
    run: () => longStreamCase(A('LIVE_AGENT')),
  },
  {
    id: '7.background',
    title: 'long run · background',
    plan: 'POST /responses background:true with a long answer → completed after ≥ LIVE_LONG_SECONDS',
    needs: ['LIVE_AGENT'],
    blocked: backgroundBlocked,
    run: () => longBackgroundCase(A('LIVE_AGENT')),
  },
  {
    id: '8.replica',
    title: 'background run polled on another replica',
    plan: 'POST /responses background:true to replica A; GET /responses/:id on replica B until completed',
    needs: ['LIVE_AGENT', 'LIVE_REPLICA_URLS'],
    blocked: () =>
      backgroundBlocked() ??
      ((env('LIVE_REPLICA_URLS') ?? '').split(',').filter((value) => value.trim()).length < 2
        ? 'needs two replica origins in LIVE_REPLICA_URLS'
        : undefined),
    run: () => replicaCase(A('LIVE_AGENT')),
  },
  {
    id: '9.approved',
    title: 'delegated · approved tool',
    plan: 'POST /responses with the delegated key asking for the approved tool → completed with that call and its output',
    needs: ['LIVE_KEY_DELEGATED', 'LIVE_AGENT_DELEGATED', 'LIVE_TOOL_APPROVED'],
    run: () =>
      toolCase(
        A('LIVE_AGENT_DELEGATED'),
        `Call the ${A('LIVE_TOOL_APPROVED')} tool once now with any valid arguments, then reply in one sentence.`,
        A('LIVE_TOOL_APPROVED'),
        A('LIVE_KEY_DELEGATED'),
      ),
  },
  {
    id: '9.unapproved',
    title: 'delegated · unapproved tool',
    plan: 'POST /responses with the delegated key asking for the unapproved tool → the tool does not run',
    needs: ['LIVE_KEY_DELEGATED', 'LIVE_AGENT_DELEGATED', 'LIVE_TOOL_UNAPPROVED'],
    run: () =>
      notRunCase(A('LIVE_KEY_DELEGATED'), A('LIVE_AGENT_DELEGATED'), A('LIVE_TOOL_UNAPPROVED')),
  },
  {
    id: '9.ungranted',
    title: 'delegated · key with no approval',
    plan: 'POST /responses with the ungranted key asking for any MCP tool → no MCP tool runs',
    needs: ['LIVE_KEY_UNGRANTED', 'LIVE_AGENT_DELEGATED', 'LIVE_TOOL_APPROVED'],
    run: () =>
      notRunCase(A('LIVE_KEY_UNGRANTED'), A('LIVE_AGENT_DELEGATED'), A('LIVE_TOOL_APPROVED')),
  },
  {
    // Last: it spends the rate window, so later runs in the same minute would be refused.
    id: '6.rate',
    title: 'rate limit',
    plan: 'POST /chat/completions for an unknown agent until 429 (≤ LIVE_RATE_MAX+1 requests, no model calls); 429 has Retry-After',
    needs: [],
    run: () => rateCase(),
  },
];

/** The tool must not run for this key: refused, denied in its output, or left out. */
async function notRunCase(key: string, agent: string, tool: string): Promise<Result> {
  const reply = await send({
    method: 'POST',
    path: '/responses',
    key,
    body: responsesBody(
      agent,
      `Call the ${tool} tool once now with any valid arguments, then reply in one sentence.`,
    ),
  });
  if (reply.status !== 200) {
    const code = errorCode(reply.json);
    return code != null && APPROVAL_REFUSALS.includes(code)
      ? { outcome: 'pass', status: reply.status, code, note: `refused: ${code}` }
      : fail(reply, 'refused for a reason other than the missing approval');
  }
  const items = responseItems(reply.json);
  const calls = items.filter(
    (item) => item.type === 'function_call' && String(item.name).includes(tool),
  );
  if (calls.length === 0) return pass(reply, 'tool not called (not offered or not chosen)');
  const ids = new Set(calls.map((item) => item.call_id));
  const outputs = items
    .filter((item) => item.type === 'function_call_output' && ids.has(item.call_id))
    .map((item) => String(item.output ?? ''));
  const refused = outputs.every((output) =>
    /consent|not (?:been )?(?:approved|granted)|denied|permission|not allowed|unauthori[sz]ed/i.test(
      output,
    ),
  );
  return refused
    ? pass(reply, `call refused: ${truncate(outputs[0] ?? '', 100)}`)
    : fail(reply, `tool appears to have run: ${truncate(outputs[0] ?? '', 120)}`);
}

function selected(item: Case): boolean {
  if (!filters || filters.length === 0) return true;
  return filters.some((filter) => item.id === filter || item.id.startsWith(`${filter}.`));
}

function line(id: string, result: Result, ms?: number): string {
  const status = result.status != null ? String(result.status) : '-';
  const time = ms != null ? `${(ms / 1000).toFixed(1)}s` : '-';
  const parts = [id.padEnd(22), result.outcome.padEnd(7), status.padEnd(4), time.padStart(7)];
  if (result.outcome === 'fail') {
    if (result.code) parts.push(`code=${result.code}`);
    if (result.note) parts.push(result.note);
    if (result.body) parts.push(`body=${result.body}`);
  } else if (result.note) {
    parts.push(result.note);
  }
  return redact(parts.join('  '));
}

async function main(): Promise<void> {
  const chosen = cases.filter(selected);
  if (chosen.length === 0) {
    console.error(
      `No case matches --rows ${rowsValue}. Cases: ${cases.map((item) => item.id).join(', ')}`,
    );
    process.exit(2);
  }
  console.log(`Live key-run test against ${base}${dryRun ? ' (dry run: nothing is sent)' : ''}`);
  if (dryRun) {
    for (const item of chosen) {
      const missing = item.needs.filter((name) => !env(name));
      const blocked = item.blocked?.();
      let state = 'will run';
      if (missing.length) state = `skip: needs ${missing.join(', ')}`;
      if (blocked) state = `skip: ${blocked}`;
      console.log(
        `${item.id.padEnd(22)} ${item.title}\n${''.padEnd(22)} ${item.plan}\n${''.padEnd(22)} → ${state}`,
      );
    }
    return;
  }
  if (!KEY) {
    console.error('LIVE_KEY is not set. Export the test key in your shell (it is never printed).');
    process.exit(2);
  }
  const counts: Record<Outcome, number> = { pass: 0, fail: 0, skipped: 0 };
  for (const item of chosen) {
    const missing = item.needs.filter((name) => !env(name));
    const blocked = item.blocked?.();
    let result: Result;
    let ms: number | undefined;
    if (blocked) result = skip(blocked);
    else if (missing.length) result = skip(`needs ${missing.join(', ')}`);
    else {
      const started = performance.now();
      try {
        result = await item.run();
      } catch (error) {
        result = {
          outcome: 'fail',
          note: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      }
      ms = performance.now() - started;
    }
    counts[result.outcome]++;
    console.log(line(item.id, result, ms));
  }
  console.log(`\n${counts.pass} passed, ${counts.fail} failed, ${counts.skipped} skipped`);
  process.exit(counts.fail > 0 ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(redact(error instanceof Error ? (error.stack ?? error.message) : String(error)));
  process.exit(1);
});
