import { verify } from 'node:crypto';
import { createServer } from 'node:http';

const prefix = '/api/channels/discord/control';
const server = createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (req.url === '/readyz' && req.method === 'GET') return send(200, { ok: true });
  if (req.headers.authorization !== 'Bearer ' + process.env.DISCORD_SERVICE_TOKEN)
    return send(401, {});
  if (req.url === prefix + '/bootstrap' && req.method === 'GET') return send(200, {});
  if (req.url === prefix + '/work' && req.method === 'POST') return send(200, { worked: false });
  if (req.url !== prefix + '/123/interaction' || req.method !== 'POST') return send(404, {});
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const event = JSON.parse(Buffer.concat(chunks).toString());
  const message = Buffer.from(event.body, 'base64');
  const signature = Buffer.from(event.signature, 'hex');
  const signed = Buffer.concat([Buffer.from(event.timestamp), message]);
  if (!verify(null, signed, process.env.TEST_PUBLIC_KEY, signature)) return send(401, {});
  return send(200, { type: 1 });
});
server.listen(Number(process.env.PORT ?? 3080), process.env.HOST ?? '0.0.0.0');
