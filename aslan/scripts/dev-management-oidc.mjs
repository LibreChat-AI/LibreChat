#!/usr/bin/env node

import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';

const host = process.env.DEV_OIDC_HOST || '127.0.0.1';
const port = Number(process.env.DEV_OIDC_PORT || 8790);
const issuer = process.env.DEV_OIDC_ISSUER || `http://host.docker.internal:${port}`;
const audience = process.env.DEV_OIDC_AUDIENCE || 'aslan-librechat-agents';
const clientId = process.env.DEV_OIDC_CLIENT_ID || 'aslan-provisioning';
const subject = process.env.DEV_OIDC_SUBJECT || 'aslan-provisioning-subject';
const clientSecret = process.env.DEV_OIDC_CLIENT_SECRET;

if (!clientSecret || clientSecret.length < 32) {
  throw new Error('DEV_OIDC_CLIENT_SECRET must contain at least 32 characters');
}

const keyId = 'aslan-development-key';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
Object.assign(jwk, { alg: 'RS256', kid: keyId, use: 'sig' });

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 16_384) throw new Error('Request too large');
  }
  const contentType = req.headers['content-type'] || '';
  if (contentType.includes('application/json')) return JSON.parse(value || '{}');
  return Object.fromEntries(new URLSearchParams(value));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${host}:${port}`);
    if (req.method === 'GET' && url.pathname === '/jwks.json') {
      return json(res, 200, { keys: [jwk] });
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { status: 'ok' });
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const input = await body(req);
      if (input.client_id !== clientId || input.client_secret !== clientSecret) {
        return json(res, 401, { error: 'invalid_client' });
      }
      const accessToken = jwt.sign(
        { azp: clientId, client_id: clientId, scope: 'agents-api/manage' },
        privateKey,
        {
          algorithm: 'RS256',
          audience,
          expiresIn: '15m',
          issuer,
          keyid: keyId,
          subject,
        },
      );
      return json(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 900,
      });
    }
    return json(res, 404, { error: 'not_found' });
  } catch {
    return json(res, 400, { error: 'invalid_request' });
  }
});

server.listen(port, host, () => {
  console.log(`Development Management OIDC listening on http://${host}:${port}`);
  console.log(`Issuer: ${issuer}`);
});
