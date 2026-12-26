/**
 * Signs up at the web process whose address is given, sends one message to an agent, follows the
 * answer and looks for it among the stored messages. The model is `agent-host-model.cjs`.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

const [origin] = process.argv.slice(2);
const ANSWER = 'pong from the run process';
let token;

async function request(path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      /* The app's own routes refuse what does not look like a browser. */
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      'X-LibreChat-Generation-Protocol': '2',
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${path}: ${response.status} ${text.slice(0, 500)}`);
  return text;
}
const call = async (path, body) => JSON.parse(await request(path, body));

const email = 'smoke@example.com';
const password = randomBytes(16).toString('hex');
await call('/api/auth/register', {
  name: 'Smoke',
  username: 'smoke',
  email,
  password,
  confirm_password: password,
});
({ token } = await call('/api/auth/login', { email, password }));
const agent = await call('/api/agents', {
  name: 'Smoke',
  provider: 'Smoke',
  model: 'smoke',
  model_parameters: {},
});

const messageId = randomUUID();
const { conversationId, generationCreatedAt } = await call('/api/agents/chat/agents', {
  endpoint: 'agents',
  agent_id: agent.id,
  text: 'ping',
  sender: 'User',
  isCreatedByUser: true,
  messageId,
  overrideUserMessageId: `${messageId}__0`,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  conversationId: null,
  clientRequestId: randomUUID(),
});
const query = new URLSearchParams({ generationProtocolVersion: '2', generationCreatedAt });
const stream = await request(`/api/agents/chat/stream/${conversationId}?${query}`);
assert.match(stream, /"final":true/, stream.slice(-1000));

const stored = await call(`/api/messages/${conversationId}`);
const reply = stored.find(({ isCreatedByUser }) => !isCreatedByUser);
assert.ok(JSON.stringify(reply)?.includes(ANSWER), JSON.stringify(stored).slice(0, 2000));
console.log('A message was answered by the run process and stored');
