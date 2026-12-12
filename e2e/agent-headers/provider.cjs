const http = require('node:http');
const { once } = require('node:events');
const provider = 'Header fixture';
const model = 'fixture-model';
const reply = 'Verified provider reply';
const fields = [
  'id',
  'idOnTheSource',
  'name',
  'username',
  'email',
  'provider',
  'role',
  'googleId',
  'facebookId',
  'openidId',
  'samlId',
  'ldapId',
  'githubId',
  'discordId',
  'appleId',
  'emailVerified',
  'twoFactorEnabled',
  'termsAccepted',
  'termsAcceptedAt',
  'tenantId',
  'tenant_id',
];
const header = (field) => `x-principal-${field.toLowerCase()}`;
const templates = Object.fromEntries(
  fields.map((f) => [header(f), `pre-{{LIBRECHAT_USER_${f.toUpperCase()}}}-post`]),
);

async function startProvider(lifecycle, port) {
  const received = [];
  const httpProvider = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push(Object.fromEntries(fields.map((f) => [f, req.headers[header(f)]])));
    const base = { id: 'chatcmpl-fixture', created: 1700000000, model };
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finish_reason] of [
        [{ role: 'assistant', content: reply }, null],
        [{}, 'stop'],
      ]) {
        res.write(
          `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' },
          ],
        }),
      );
    }
  });
  await lifecycle.acquire(
    async () => {
      const listening = once(httpProvider, 'listening');
      httpProvider.listen(port + 1, '127.0.0.1');
      await listening;
      return httpProvider;
    },
    (s) =>
      new Promise((resolve) => {
        s.close(resolve);
        s.closeAllConnections();
      }),
  );

  return received;
}
module.exports = { fields, templates, provider, model, reply, startProvider };
