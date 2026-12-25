import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Agent, ProxyAgent, Response } from 'undici';
import type { OpenIDUser } from './openid/types';
import { createOpenIDRefreshOwnershipError } from './openid/errors';
import { getProxyDispatcherForUrl } from '~/utils/proxy';
import { createSharePointHandlers } from './sharepoint';

const config = {
  enabled: true,
  reuse: true,
  base: 'https://tenant.sharepoint.com',
  pickerScope: 'https://tenant.sharepoint.com/AllSites.Read',
  graphScope: 'Files.Read.All',
};
const user: OpenIDUser = {
  provider: 'openid',
  openidId: 'subject',
  federatedTokens: { access_token: 'upstream-assertion' },
};
const graphUrl = 'https://graph.microsoft.com/v1.0/drives/b!drive/items/ABC_123/content';
const endpoint = '/api/auth/sharepoint-download?driveId=b!drive&itemId=ABC_123';
const location = 'https://tenant-my.sharepoint.com/download?sig=short-lived';

function setup(options = config, sessionBacked = false) {
  const fetch = jest.fn();
  const exchange = jest
    .fn()
    .mockResolvedValue({ access_token: 'opaque-graph-token', expires_in: 60 });
  const assertGeneration = jest.fn().mockResolvedValue(undefined);
  const log = jest.fn();
  const warn = jest.fn();
  const clear = jest.fn();
  const getConfig = jest.fn().mockResolvedValue(undefined);
  const authorize = jest.fn().mockResolvedValue(undefined);
  const deliver: Parameters<typeof createSharePointHandlers>[0]['deliver'] = async (
    _input,
    operation,
  ) =>
    operation(async (send) => {
      await authorize();
      return send();
    });
  const handlers = createSharePointHandlers({
    options: () => options,
    exchange,
    assertGeneration,
    deliver,
    clear,
    getConfig,
    log,
    warn,
    proxy: getProxyDispatcherForUrl,
    request: fetch,
  });
  const app = express();
  app.get('/api/auth/graph-token', (req, res) => {
    void handlers.picker(
      {
        query: req.query,
        user,
        session: sessionBacked
          ? { openidTokens: { accessToken: 'upstream-assertion' } }
          : undefined,
      },
      res,
    );
  });
  app.get('/api/auth/sharepoint-download', (req, res) => {
    void handlers.download(
      {
        query: req.query,
        user,
        session: sessionBacked
          ? { openidTokens: { accessToken: 'upstream-assertion' } }
          : undefined,
      },
      res,
    );
  });
  return {
    client: request(app),
    fetch,
    exchange,
    assertGeneration,
    authorize,
    getConfig,
    log,
    warn,
    clear,
  };
}

describe('SharePoint download', () => {
  it('streams the delegated file without returning the Graph token or sending it to the redirect', async () => {
    const { client, fetch, exchange } = setup();
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
      .mockResolvedValueOnce(
        new Response('file content', { headers: { 'content-type': 'text/html' } }),
      );

    const response = await client
      .get(endpoint)
      .query({
        scopes: 'ignored',
        downloadUrl: 'https://untrusted.example/content',
      })
      .expect(200);
    expect(exchange).toHaveBeenCalledWith(
      user,
      'upstream-assertion',
      'https://graph.microsoft.com/Files.Read.All',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]).toEqual([
      graphUrl,
      expect.objectContaining({
        headers: { Authorization: 'Bearer opaque-graph-token' },
        redirect: 'manual',
      }),
    ]);
    expect(String(fetch.mock.calls[1][0])).toBe(location);
    expect(fetch.mock.calls[1][1]).toMatchObject({ redirect: 'error' });
    expect(fetch.mock.calls[1][1]).not.toHaveProperty('headers');

    expect(response.body.toString()).toBe('file content');
    expect(response.headers).toMatchObject({
      'cache-control': 'no-store',
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment',
      'x-content-type-options': 'nosniff',
      'x-sharepoint-content-type': 'text/html',
    });
    expect(response.headers).not.toHaveProperty('location');
  });

  it('uses the configured proxy for Graph and honors NO_PROXY for the validated redirect', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      PROXY: 'http://127.0.0.1:4040',
      no_proxy: '.sharepoint.com',
    });
    try {
      const { client, fetch } = setup();
      fetch
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
        .mockResolvedValueOnce(new Response('file'));

      const response = await client.get(endpoint).expect(200);
      expect(response.body.toString()).toBe('file');
      expect(fetch.mock.calls[0][1].dispatcher).toBeInstanceOf(ProxyAgent);
      expect(fetch.mock.calls[1][1].dispatcher).toBeInstanceOf(Agent);
      expect(fetch.mock.calls[1][1]).not.toHaveProperty('headers');
    } finally {
      env.restore();
    }
  });

  it.each([
    'https://127.0.0.1/',
    'https://tenant.sharepoint.com.untrusted.example/',
    'http://tenant.sharepoint.com/',
    'https://user@tenant.sharepoint.com/',
    'https://tenant.sharepoint.com:8443/',
  ])('rejects untrusted Graph redirect %s before fetching it', async (location) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    await client.get(endpoint).expect(502);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['..', 'a/b', '%2e%2e', '%2f', ['first', 'second']])(
    'rejects invalid item ID %p before exchange',
    async (itemId) => {
      const { client, exchange } = setup();
      await client
        .get('/api/auth/sharepoint-download')
        .query({ driveId: 'known', itemId })
        .expect(400);
      expect(exchange).not.toHaveBeenCalled();
    },
  );

  it.each([
    'https://graph.microsoft.com/.default',
    'Files.Read.All GroupMember.Read.All',
    'https://example.com/Files.Read',
  ])('rejects invalid operator Graph configuration %s', async (graphScope) => {
    const { client, exchange } = setup({ ...config, graphScope });
    await client.get(endpoint).expect(403);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('returns a safe response when Graph denies access', async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response('sensitive upstream content', { status: 403 }));
    const response = await client.get(endpoint).expect(404);
    expect(response.body).toEqual({ message: 'SharePoint file is unavailable' });
  });

  it('rejects files larger than the configured upload limit', async () => {
    const { client, fetch, getConfig } = setup();
    getConfig.mockResolvedValueOnce({ fileConfig: { serverFileSizeLimit: 1 } });
    fetch.mockResolvedValueOnce(
      new Response('sample', { headers: { 'Content-Length': '1048577' } }),
    );
    const response = await client.get(endpoint).expect(413);
    expect(response.body).toEqual({ message: 'SharePoint file exceeds the server upload limit' });
  });

  it('keeps an unknown-length oversized response from completing', async () => {
    const { client, fetch, getConfig } = setup();
    getConfig.mockResolvedValueOnce({ fileConfig: { serverFileSizeLimit: 1 } });
    fetch.mockResolvedValueOnce(new Response(new Uint8Array(1048577)));
    await expect(client.get(endpoint)).rejects.toThrow(/aborted|socket hang up/);
  });

  it('withholds downloads for an OpenID generation revoked before the exchange', async () => {
    const { client, fetch, assertGeneration, clear } = setup(config, true);
    assertGeneration.mockRejectedValueOnce(createOpenIDRefreshOwnershipError('revoked'));
    await client.get(endpoint).expect(401);
    expect(fetch).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('withholds a prepared file when logout wins before response headers are sent', async () => {
    const { client, fetch, authorize, clear } = setup(config, true);
    fetch.mockResolvedValueOnce(new Response('private file'));
    authorize.mockRejectedValueOnce(createOpenIDRefreshOwnershipError('revoked before streaming'));

    const response = await client.get(endpoint).expect(401);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response.text).not.toContain('private file');
    expect(response.headers).not.toHaveProperty('content-disposition');
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

describe('SharePoint picker', () => {
  const pickerEndpoint = '/api/auth/graph-token';
  const sharePointAud = '00000003-0000-0ff1-ce00-000000000000';

  it('accepts a SharePoint token carrying the configured scope plus extra read-only scopes', async () => {
    const { client, exchange, warn } = setup();
    const token = jwt.sign(
      {
        aud: sharePointAud,
        scp: 'AllSites.Read Files.Read.All Group.Read.All GroupMember.Read.All People.Read User.Read User.ReadBasic.All',
      },
      'test-key',
    );
    exchange.mockResolvedValueOnce({ access_token: token, expires_in: 3600 });

    const response = await client
      .get(pickerEndpoint)
      .query({ scopes: config.pickerScope })
      .expect(200);
    expect(response.body).toEqual({
      access_token: token,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: config.pickerScope,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['AllSites.Read AllSites.Write', ['AllSites.Write']],
    ['AllSites.Read Files.ReadWrite.All', ['Files.ReadWrite.All']],
    ['AllSites.Read AllSites.Manage', ['AllSites.Manage']],
    ['AllSites.Read AllSites.FullControl', ['AllSites.FullControl']],
    ['AllSites.Read Sites.Selected', ['Sites.Selected']],
    ['AllSites.Read Write.Read', ['Write.Read']],
  ])(
    'withholds picker token with disallowed scope %s and logs only reason and unexpected scope names',
    async (scp, unexpectedScopes) => {
      const { client, exchange, warn } = setup();
      const token = jwt.sign({ aud: sharePointAud, scp, sub: 'secret-subject' }, 'test-key');
      exchange.mockResolvedValueOnce({ access_token: token, expires_in: 3600 });

      const response = await client
        .get(pickerEndpoint)
        .query({ scopes: config.pickerScope })
        .expect(403);
      expect(response.body).toEqual({
        message: 'Entra did not issue the configured SharePoint picker permissions',
      });
      expect(warn).toHaveBeenCalledWith({
        reason: 'disallowed_scopes',
        unexpectedScopes,
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(token);
      expect(logged).not.toContain('secret-subject');
    },
  );

  it('withholds a read-only token that omits the configured picker scope', async () => {
    const { client, exchange, warn } = setup();
    const token = jwt.sign({ aud: sharePointAud, scp: 'MyFiles.Read User.Read' }, 'test-key');
    exchange.mockResolvedValueOnce({ access_token: token, expires_in: 3600 });

    await client.get(pickerEndpoint).query({ scopes: config.pickerScope }).expect(403);
    expect(warn).toHaveBeenCalledWith({ reason: 'missing_configured_scopes' });
  });
});
