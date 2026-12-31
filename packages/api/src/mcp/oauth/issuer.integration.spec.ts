import { Keyv } from 'keyv';
import * as http from 'http';
import { logger } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { AddressInfo } from 'net';
import type { MCPOAuthTokens } from './types';
import { IssuerError, getIssuerPolicy } from './issuer';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from './handler';

type Answer = { status?: number; body?: unknown; hang?: boolean };
type Site = {
  origin: string;
  pages: Record<string, Answer | ((body: string) => Answer)>;
  requests: { path: string; body: string; headers: http.IncomingHttpHeaders }[];
  close: () => Promise<void>;
};

async function openSite(): Promise<Site> {
  const site: Site = { origin: '', pages: {}, requests: [], close: async () => undefined };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const path = req.url ?? '/';
      site.requests.push({ path, body, headers: req.headers });
      const page = site.pages[path];
      const answer = typeof page === 'function' ? page(body) : page;
      if (answer?.hang) return;
      res.writeHead(answer?.status ?? (answer ? 200 : 404), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer?.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  site.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return site;
}

const OAUTH = '/.well-known/oauth-authorization-server';
const OPENID = '/.well-known/openid-configuration';

describe('the issuer of a sign-in (real HTTP servers)', () => {
  /** The MCP server, or the gateway in front of it. */
  let gateway: Site;
  /** Where the person signs in. */
  let provider: Site;
  /** Where the provider gives out tokens; another origin, as with Google. */
  let tokens: Site;
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    [gateway, provider, tokens] = await Promise.all([openSite(), openSite(), openSite()]);
    gateway.pages['/register'] = (body) => ({
      status: 201,
      body: { client_id: 'client', client_secret: 'secret', ...JSON.parse(body) },
    });
    for (const site of [gateway, provider, tokens]) {
      site.pages['/token'] = { body: { access_token: 'secret', token_type: 'Bearer' } };
    }
    warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([gateway, provider, tokens].map((site) => site.close()));
  });

  const metadata = (issuer: string, page: string, token: string, extra: object = {}): Answer => ({
    body: {
      issuer,
      authorization_endpoint: `${page}/authorize`,
      token_endpoint: `${token}/token`,
      registration_endpoint: `${gateway.origin}/register`,
      response_types_supported: ['code'],
      ...extra,
    },
  });

  let flows: FlowStateManager<MCPOAuthTokens>;

  async function signIn({
    name = 'files',
    persist,
    protocol,
    source = 'yaml',
    iss,
    oauth,
    path = '',
  }: {
    name?: string;
    persist?: () => Promise<MCPOAuthTokens>;
    protocol?: MCPOptions['protocol'];
    source?: string;
    iss?: string;
    oauth?: MCPOptions['oauth'];
    path?: string;
  }) {
    flows = new FlowStateManager<MCPOAuthTokens>(new Keyv(), { ttl: 60_000, ci: true });
    const { flowId, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
      name,
      `${gateway.origin}${path}`,
      'user',
      { 'X-Gateway-Key': 'private' },
      oauth,
      undefined,
      undefined,
      [gateway, provider, tokens].map(({ origin }) => new URL(origin).host),
      undefined,
      undefined,
      false,
      getIssuerPolicy({ protocol, oauth, source }),
    );
    await flows.initFlow(flowId, 'mcp_oauth', flowMetadata);
    return MCPOAuthHandler.completeOAuthFlow(
      flowId,
      'code',
      flows,
      {},
      persist,
      undefined,
      undefined,
      undefined,
      iss,
    );
  }

  const warnings = () =>
    warn.mock.calls.filter(([text]) => String(text).includes('The sign-in goes on')).length;
  const codesSent = () =>
    [gateway, provider, tokens]
      .flatMap(({ requests }) => requests)
      .filter(({ body }) => body.includes('code=code')).length;

  describe('what the flow keeps of a sign-in that failed', () => {
    const kept = () =>
      flows.getFlowState(MCPOAuthHandler.generateFlowId('user', 'expired'), 'mcp_oauth');

    beforeEach(() => {
      gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
    });

    it('is the code of a provider that was not confirmed', async () => {
      const attempt = signIn({ name: 'expired', protocol: 'auto', iss: 'https://other.example' });
      await expect(attempt).rejects.toThrow(IssuerError);
      expect(await kept()).toMatchObject({ status: 'FAILED', error: 'issuer_mismatch' });
    });

    it('is a fixed sentence for an error that names the server', async () => {
      const persist = () => Promise.reject(new Error('Tokens of "expired" were not stored'));
      await expect(signIn({ name: 'expired', persist })).rejects.toThrow('were not stored');
      expect(await kept()).toMatchObject({ status: 'FAILED', error: 'OAuth callback failed' });
    });
  });

  describe('metadata that names another issuer', () => {
    const settings = ['legacy', 'auto'] as const;

    it.each(settings)('accepts one address for many tenants (%s)', async (protocol) => {
      gateway.pages[OAUTH] = metadata(
        `${provider.origin}/{tenantid}/v2.0`,
        provider.origin,
        provider.origin,
      );
      await expect(signIn({ protocol })).resolves.toMatchObject({ access_token: 'secret' });
      expect(warnings()).toBe(protocol === 'legacy' ? 1 : 0);
    });

    it.each(settings)("accepts Google's two origins behind a gateway (%s)", async (protocol) => {
      const google = metadata(provider.origin, provider.origin, tokens.origin);
      gateway.pages[OAUTH] = google;
      provider.pages[OPENID] = {
        body: {
          ...(google.body as object),
          jwks_uri: `${provider.origin}/keys`,
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        },
      };
      await expect(signIn({ protocol, iss: provider.origin })).resolves.toMatchObject({
        access_token: 'secret',
      });
      expect(codesSent()).toBe(1);
      for (const { headers } of provider.requests) {
        expect(headers).not.toHaveProperty('x-gateway-key');
      }
    });

    it.each(settings)('accepts the root of the server as its issuer (%s)', async (protocol) => {
      gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
      await expect(signIn({ protocol, path: '/mcp' })).resolves.toBeDefined();
      expect(warnings()).toBe(0);
    });

    it.each<[string, () => Answer | undefined]>([
      ['lists other addresses', () => metadata(provider.origin, provider.origin, provider.origin)],
      ['publishes nothing', () => undefined],
    ])(
      'refuses with `auto` if that issuer %s, and goes on with `legacy`',
      async (_name, answer) => {
        gateway.pages[OAUTH] = metadata(provider.origin, provider.origin, tokens.origin);
        const published = answer();
        if (published) provider.pages[OAUTH] = published;

        await expect(signIn({ protocol: 'auto' })).rejects.toThrow(IssuerError);
        expect(gateway.requests.some(({ path }) => path === '/register')).toBe(false);
        await expect(signIn({})).resolves.toBeDefined();
        expect(warnings()).toBe(1);
      },
    );

    it('goes on with `auto` for a server that is excepted', async () => {
      gateway.pages[OAUTH] = metadata(provider.origin, provider.origin, tokens.origin);
      await expect(
        signIn({ protocol: 'auto', oauth: { skip_issuer_check: true } }),
      ).resolves.toBeDefined();
      expect(warnings()).toBe(1);
    });

    it('never checks configured addresses', async () => {
      await expect(
        signIn({
          protocol: 'auto',
          iss: 'https://elsewhere.example.com',
          oauth: {
            client_id: 'client',
            authorization_url: `${provider.origin}/authorize`,
            token_url: `${tokens.origin}/token`,
          },
        }),
      ).resolves.toBeDefined();
      expect(warnings()).toBe(0);
    });

    it.each(settings)('never checks a server without metadata (%s)', async (protocol) => {
      await expect(signIn({ protocol, iss: provider.origin })).resolves.toBeDefined();
      expect(warnings()).toBe(0);
    });
  });

  describe('another issuer in the callback', () => {
    const settings = ['legacy', 'auto'] as const;

    it.each(settings)("accepts Microsoft's shared address (%s)", async (protocol) => {
      gateway.pages[OAUTH] = metadata(
        `${provider.origin}/{tenantid}/v2.0`,
        `${provider.origin}/common`,
        `${provider.origin}/common`,
      );
      provider.pages['/common/token'] = provider.pages['/token'];
      await expect(
        signIn({ protocol, iss: `${provider.origin}/7f3c/v2.0` }),
      ).resolves.toBeDefined();
    });

    it.each(settings)(
      'accepts Google behind a gateway with its own name (%s)',
      async (protocol) => {
        gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
        provider.pages[OAUTH] = metadata(provider.origin, provider.origin, tokens.origin);
        await expect(signIn({ protocol, iss: provider.origin })).resolves.toBeDefined();
        expect(warnings()).toBe(0);
      },
    );

    it.each<[string, () => string]>([
      ['publishes nothing', () => provider.origin],
      ['is somewhere else', () => 'https://elsewhere.example.com'],
      ['is no address', () => 'not an address'],
      ['is empty', () => ''],
    ])('refuses with `auto` if it %s, and goes on with `legacy`', async (_name, getIss) => {
      gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
      const iss = getIss();
      await expect(signIn({ protocol: 'auto', iss })).rejects.toThrow(IssuerError);
      expect(codesSent()).toBe(0);
      expect(warnings()).toBe(0);

      await expect(signIn({ iss })).resolves.toBeDefined();
      expect(warnings()).toBe(1);
      if (iss) expect(JSON.stringify(warn.mock.calls)).not.toContain(iss);
    });

    it('does not wait long for an issuer that stays silent', async () => {
      gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
      provider.pages[OAUTH] = { hang: true };
      const start = Date.now();
      await expect(signIn({ protocol: 'auto', iss: provider.origin })).rejects.toThrow(IssuerError);
      expect(Date.now() - start).toBeLessThan(4500);
    });
  });

  describe('an issuer that is announced', () => {
    const announced = { authorization_response_iss_parameter_supported: true };

    it('must come back with `auto`, and is only missed with `legacy`', async () => {
      gateway.pages[OAUTH] = metadata(gateway.origin, gateway.origin, gateway.origin, announced);
      await expect(signIn({ protocol: 'auto' })).rejects.toThrow(IssuerError);
      expect(codesSent()).toBe(0);
      await expect(signIn({ protocol: 'auto', iss: gateway.origin })).resolves.toBeDefined();
      expect(warnings()).toBe(0);
      await expect(signIn({})).resolves.toBeDefined();
      expect(warnings()).toBe(1);
    });

    it('must also come back if only an OpenID document announces it', async () => {
      const { body } = metadata(gateway.origin, gateway.origin, gateway.origin, announced);
      gateway.pages[OPENID] = {
        body: {
          ...(body as object),
          jwks_uri: `${gateway.origin}/keys`,
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        },
      };
      await expect(signIn({ protocol: 'auto' })).rejects.toThrow(IssuerError);
      expect(codesSent()).toBe(0);
      await expect(signIn({ protocol: 'auto', iss: gateway.origin })).resolves.toBeDefined();
    });

    it('may be missing if it is not announced', async () => {
      gateway.pages[OAUTH] = metadata(gateway.origin, gateway.origin, gateway.origin);
      await expect(signIn({ protocol: 'auto' })).resolves.toBeDefined();
      expect(warnings()).toBe(0);
    });
  });

  describe('an issuer whose metadata lists another token address', () => {
    /** The provider gives out tokens itself, and the server lists an address of its own. */
    const names: [string, () => string][] = [
      ['itself', () => gateway.origin],
      ['the provider', () => provider.origin],
    ];
    const prepare = (name: string) => {
      gateway.pages[OAUTH] = metadata(name, provider.origin, gateway.origin);
      provider.pages[OAUTH] = metadata(provider.origin, provider.origin, provider.origin);
    };

    it.each(names)('is refused for a server of a person that names %s', async (_name, getName) => {
      prepare(getName());
      for (const source of ['user', 'plugin', undefined]) {
        const attempt = { source: source ?? '', iss: provider.origin };
        await expect(signIn(attempt)).rejects.toThrow(IssuerError);
      }
      expect(codesSent()).toBe(0);
    });

    it.each(names)('is logged for a server of an admin that names %s', async (_name, getName) => {
      prepare(getName());
      for (const source of ['yaml', 'config']) {
        warn.mockClear();
        await expect(signIn({ source, iss: provider.origin })).resolves.toBeDefined();
        expect(warnings()).toBe(1);
      }
    });

    it.each(names)('is refused with `auto` for one that names %s', async (_name, getName) => {
      prepare(getName());
      const attempt = { protocol: 'auto' as const, iss: provider.origin };
      await expect(signIn(attempt)).rejects.toThrow(IssuerError);
      expect(codesSent()).toBe(0);
      const oauth = { skip_issuer_check: true };
      await expect(signIn({ ...attempt, oauth })).resolves.toBeDefined();
      await expect(signIn({ ...attempt, oauth, source: 'user' })).rejects.toThrow(IssuerError);
    });
  });

  describe('a server of a person', () => {
    it('goes on if the other issuer cannot be read', async () => {
      gateway.pages[OAUTH] = metadata(provider.origin, provider.origin, tokens.origin);
      await expect(signIn({ source: 'user' })).resolves.toBeDefined();
      gateway.pages[OAUTH] = metadata(gateway.origin, provider.origin, tokens.origin);
      await expect(signIn({ source: 'user', iss: provider.origin })).resolves.toBeDefined();
      await expect(
        signIn({ source: 'user', iss: 'https://elsewhere.example.com' }),
      ).resolves.toBeDefined();
      expect(warnings()).toBe(3);
    });

    it("goes on with Google's two origins and Microsoft's shared address", async () => {
      const google = metadata(provider.origin, provider.origin, tokens.origin);
      provider.pages[OAUTH] = google;
      for (const answer of [google, metadata(gateway.origin, provider.origin, tokens.origin)]) {
        gateway.pages[OAUTH] = answer;
        await expect(signIn({ source: 'user', iss: provider.origin })).resolves.toBeDefined();
      }
      gateway.pages[OAUTH] = metadata(
        `${provider.origin}/{tenantid}/v2.0`,
        provider.origin,
        provider.origin,
      );
      await expect(
        signIn({ source: 'user', iss: `${provider.origin}/7f3c/v2.0` }),
      ).resolves.toBeDefined();
      expect(warnings()).toBe(0);
    });

    it('goes on if an announced issuer is missing', async () => {
      gateway.pages[OAUTH] = metadata(gateway.origin, gateway.origin, gateway.origin, {
        authorization_response_iss_parameter_supported: true,
      });
      await expect(signIn({ source: 'user' })).resolves.toBeDefined();
      expect(warnings()).toBe(1);
    });
  });

  describe('registration', () => {
    const types = () =>
      gateway.requests
        .filter(({ path }) => path === '/register')
        .map(({ body }) => JSON.parse(body).application_type);

    beforeEach(() => {
      gateway.pages[OAUTH] = metadata(gateway.origin, gateway.origin, gateway.origin);
    });

    it.each([
      ['http://localhost:3080', 'native'],
      ['https://chat.example.com', 'web'],
    ])('says for %s that the client is %s', async (domain, type) => {
      const before = process.env.DOMAIN_SERVER;
      process.env.DOMAIN_SERVER = domain;
      try {
        await signIn({});
      } finally {
        if (before === undefined) delete process.env.DOMAIN_SERVER;
        else process.env.DOMAIN_SERVER = before;
      }
      expect(types()).toEqual([type]);
    });

    it('tries once more without the type if it is refused', async () => {
      const accept = gateway.pages['/register'] as (body: string) => Answer;
      gateway.pages['/register'] = (body) =>
        'application_type' in JSON.parse(body)
          ? { status: 400, body: { error: 'invalid_client_metadata' } }
          : accept(body);
      await expect(signIn({})).resolves.toBeDefined();
      expect(types()).toEqual([expect.any(String), undefined]);
    });

    describe('with offline access that only the issuer lists', () => {
      const offline = {
        scopes_supported: ['offline_access'],
        grant_types_supported: ['refresh_token'],
      };
      const asked = () =>
        gateway.requests
          .filter(({ path }) => path === '/register')
          .map(({ body }) => {
            const { application_type, scope } = JSON.parse(body);
            return [application_type != null, scope];
          });

      beforeEach(() => {
        gateway.pages['/.well-known/oauth-protected-resource'] = {
          body: {
            resource: gateway.origin,
            authorization_servers: [gateway.origin],
            scopes_supported: ['read'],
          },
        };
      });

      it('asks for it once the metadata is confirmed, and not if it is refused', async () => {
        const answer = metadata(provider.origin, provider.origin, tokens.origin, offline);
        gateway.pages[OAUTH] = answer;
        await expect(signIn({ protocol: 'auto' })).rejects.toThrow(IssuerError);
        expect(asked()).toEqual([]);
        provider.pages[OAUTH] = answer;
        await expect(signIn({ protocol: 'auto' })).resolves.toBeDefined();
        expect(asked()).toEqual([[true, 'read offline_access']]);
      });

      it('registers without both if the provider refuses the type and the scope', async () => {
        gateway.pages[OAUTH] = metadata(gateway.origin, gateway.origin, gateway.origin, offline);
        const accept = gateway.pages['/register'] as (body: string) => Answer;
        gateway.pages['/register'] = (body) => {
          const { application_type, scope } = JSON.parse(body);
          if (application_type != null) {
            return { status: 400, body: { error: 'invalid_client_metadata' } };
          }
          return scope.includes('offline_access')
            ? { status: 400, body: { error: 'invalid_scope' } }
            : accept(body);
        };
        await expect(signIn({})).resolves.toBeDefined();
        expect(asked()).toEqual([
          [true, 'read offline_access'],
          [false, 'read offline_access'],
          [true, 'read'],
          [false, 'read'],
        ]);
      });
    });

    it('does not try again if the provider fails', async () => {
      gateway.pages['/register'] = { status: 503 };
      await expect(signIn({})).rejects.toThrow();
      expect(types()).toHaveLength(1);
    });
  });
});
