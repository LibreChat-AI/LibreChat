#!/usr/bin/env node

/**
 * Protected MCP resource used by the resumable OAuth Playwright regression.
 * LibreChat starts the configured OAuth flow before opening the resource when
 * no user token exists, so the test deliberately leaves authorization pending.
 */

const http = require('node:http');
const { keepIdleConnections } = require('./keepalive');
const { randomUUID } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const sessions = new Map();
let accessToken = 'e2e-approved-access-token';
let refreshToken = 'e2e-refresh-token';
let issued = 0;

const PORT = Number(process.env.E2E_MCP_OAUTH_PORT || 8767);
const HOST = '127.0.0.1';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  /** Ends the current sign-in: its access token, and with `refresh` the way to renew it. */
  if (url.pathname === '/__e2e/expire' && req.method === 'POST') {
    issued += 1;
    accessToken = `e2e-access-token-${issued}`;
    if (url.searchParams.has('refresh')) refreshToken = `e2e-refresh-token-${issued}`;
    res.writeHead(204).end();
    return;
  }

  if (url.pathname === '/authorize' && req.method === 'GET') {
    if (url.searchParams.get('approve') === '1') {
      const redirect = new URL(url.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'e2e-approved-code');
      redirect.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { Location: redirect.toString() });
      res.end();
      return;
    }
    if (url.searchParams.get('deny') === '1') {
      const redirect = new URL(url.searchParams.get('redirect_uri'));
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { Location: redirect.toString() });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Authorization intentionally remains pending for the E2E test.');
    return;
  }

  if (url.pathname === '/token' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = new URLSearchParams(Buffer.concat(chunks).toString());
    if (body.get('code') === 'e2e-approved-code' || body.get('refresh_token') === refreshToken) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: refreshToken,
        }),
      );
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    const renewal = body.get('grant_type') === 'refresh_token';
    res.end(JSON.stringify({ error: renewal ? 'invalid_grant' : 'authorization_pending' }));
    return;
  }

  if (url.pathname === '/mcp') {
    if (req.headers.authorization === `Bearer ${accessToken}`) {
      const sid = req.headers['mcp-session-id'];
      let transport = typeof sid === 'string' ? sessions.get(sid) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
        const mcp = new McpServer({ name: 'e2e-oauth', version: '1.0.0' });
        mcp.registerTool(
          'echo',
          { description: 'Echo for OAuth reconnection tests.', inputSchema: {} },
          async () => ({ content: [{ type: 'text', text: 'E2E OAuth MCP ready' }] }),
        );
        await mcp.connect(transport);
      }
      await transport.handleRequest(req, res);
      if (transport.sessionId && !sessions.has(transport.sessionId)) {
        sessions.set(transport.sessionId, transport);
        transport.onclose = () => sessions.delete(transport.sessionId);
      }
      return;
    }
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer realm="e2e-oauth"',
    });
    res.end(JSON.stringify({ error: 'invalid_token' }));
    return;
  }

  res.writeHead(404);
  res.end();
});

keepIdleConnections(server);
server.listen(PORT, HOST, () => {
  console.log(`[e2e] fake OAuth MCP resource listening on http://${HOST}:${PORT}/mcp`);
});
