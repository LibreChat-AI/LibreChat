import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Json } from './json.mts';

/** How the app is known here, and the audience of an API caller's own token. */
export const CLIENT = { id: 'golden-client', secret: 'golden-client-secret' };
export const AUDIENCE = 'golden-api';
/** What the token for the `exchanged` MCP server is asked for. */
export const EXCHANGE_SCOPES = 'golden-server/.default';

/** What the provider knows the `traded` MCP server as, for the standard token exchange. */
export const TRADED = 'golden-traded';

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const TRADE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';
const PERSON = { sub: 'golden-subject', email: 'signed-in@example.com', name: 'Golden' };

/** One request for a token, as it arrived. */
export interface Grant {
  type: string;
  assertion?: string;
  scope?: string;
  audience?: string;
}

/**
 * An OpenID provider that signs one person in. It speaks TLS, as the app requires of one, and
 * takes only what it gave out itself: a code and a refresh token once, and for an exchange an
 * access token that has neither run out nor been ended.
 */
export class Identity {
  /** The certificate the app has to trust. */
  ca = '';
  issuer = '';
  grants: Grant[] = [];
  /** Seconds an access token of a sign-in is valid. */
  lifetime = 3600;
  /** It gives no tokens for now. */
  down = false;
  private nonces = new Map<string, string>();
  /** When each access token of a sign-in runs out. */
  private access = new Map<string, number>();
  private refresh = new Set<string>();
  private folder = '';
  private server: https.Server | undefined;
  private keys: Awaited<ReturnType<typeof generateKeyPair>> | undefined;

  async start(): Promise<string> {
    this.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-idp-'));
    this.ca = path.join(this.folder, 'cert.pem');
    const key = path.join(this.folder, 'key.pem');
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
        ...['-keyout', key, '-out', this.ca],
        ...['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
      ],
      { stdio: 'ignore' },
    );
    this.keys = await generateKeyPair('RS256');
    this.server = https.createServer(
      { key: fs.readFileSync(key), cert: fs.readFileSync(this.ca) },
      (req, res) => {
        this.answer(req, res).catch(() => res.destroy());
      },
    );
    const { server } = this;
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('Provider has no port');
    this.issuer = `https://localhost:${address.port}`;
    return this.issuer;
  }

  async stop(): Promise<void> {
    const { server } = this;
    if (!server) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(this.folder, { recursive: true, force: true });
  }

  /** What the person's browser is sent back to after they agreed to the sign-in at `url`. */
  agree(url: string): string {
    const { searchParams: asked } = new URL(url);
    const code = randomUUID();
    this.nonces.set(code, asked.get('nonce') ?? '');
    const back = new URL(asked.get('redirect_uri') ?? '');
    back.searchParams.set('code', code);
    back.searchParams.set('state', asked.get('state') ?? '');
    back.searchParams.set('iss', this.issuer);
    return `${back.pathname}${back.search}`;
  }

  /** Ends every access token given out so far before its time. Refresh tokens stay good. */
  endAccess(): void {
    this.access.clear();
  }

  /** Ends every sign-in there is, as when the person is switched off. */
  endAll(): void {
    this.endAccess();
    this.refresh.clear();
  }

  /** A signed token of the person, as an API caller sends it. */
  sign(audience: string, claims: Json = {}): Promise<string> {
    if (!this.keys) throw new Error('The provider has not started');
    return new SignJWT({ ...PERSON, email_verified: true, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'golden' })
      .setIssuer(this.issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime('1h')
      .sign(this.keys.privateKey);
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { issuer } = this;
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    switch (new URL(req.url ?? '/', issuer).pathname) {
      case '/.well-known/openid-configuration':
        return send({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
          jwks_uri: `${issuer}/keys`,
          scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          authorization_response_iss_parameter_supported: true,
        });
      case '/keys': {
        if (!this.keys) return send({}, 503);
        const key = await exportJWK(this.keys.publicKey);
        return send({ keys: [{ ...key, kid: 'golden', alg: 'RS256', use: 'sig' }] });
      }
      case '/userinfo':
        return send({ ...PERSON, email_verified: true });
      case '/token':
        return send(...(await this.token(req)));
      default:
        return send({}, 404);
    }
  }

  /** Whether `assertion` is the person's: a token of a sign-in, or one signed for an API caller. */
  private async takes(assertion: string): Promise<boolean> {
    const end = this.access.get(assertion);
    if (end !== undefined) return end > Date.now();
    if (!this.keys) return false;
    const { issuer } = this;
    return jwtVerify(assertion, this.keys.publicKey, { issuer, audience: AUDIENCE }).then(
      () => true,
      () => false,
    );
  }

  /** RFC 8693. A token it does not take is an invalid request there, and not an invalid grant. */
  private async trade(form: URLSearchParams): Promise<[Json, number?]> {
    const subject = form.get('subject_token') ?? '';
    const isAccess = form.get('subject_token_type') === ACCESS_TOKEN;
    if (!isAccess || !(await this.takes(subject))) return [{ error: 'invalid_request' }, 400];
    if (form.get('audience') !== TRADED) return [{ error: 'invalid_target' }, 400];
    return [
      {
        access_token: tradedFor(subject),
        issued_token_type: ACCESS_TOKEN,
        token_type: 'Bearer',
        expires_in: 3600,
      },
    ];
  }

  private async token(req: IncomingMessage): Promise<[Json, number?]> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const type = form.get('grant_type') ?? '';
    if (this.down) return [{ error: 'temporarily_unavailable' }, 503];
    if (!knows(req, form)) return [{ error: 'invalid_client' }, 401];

    const assertion = form.get('assertion') ?? undefined;
    const scope = form.get('scope') ?? undefined;
    const audience = form.get('audience') ?? undefined;
    this.grants.push({
      type: { [EXCHANGE]: 'exchange', [TRADE]: 'trade' }[type] ?? type,
      assertion: assertion ?? form.get('subject_token') ?? undefined,
      scope,
      ...(audience && { audience }),
    });
    const refused: [Json, number] = [{ error: 'invalid_grant' }, 400];
    if (type === EXCHANGE) {
      if (!(await this.takes(assertion ?? ''))) return refused;
      return [
        { access_token: exchangedFor(assertion ?? ''), token_type: 'Bearer', expires_in: 3600 },
      ];
    }
    if (type === TRADE) return this.trade(form);
    const code = form.get('code') ?? '';
    const nonce = this.nonces.get(code);
    const isKnown =
      type === 'refresh_token'
        ? this.refresh.delete(form.get('refresh_token') ?? '')
        : this.nonces.delete(code);
    if (!isKnown) return refused;
    const access = `golden-access-${randomUUID()}`;
    const refresh = `golden-refresh-${randomUUID()}`;
    this.access.set(access, Date.now() + this.lifetime * 1000);
    this.refresh.add(refresh);
    return [
      {
        access_token: access,
        refresh_token: refresh,
        id_token: await this.sign(CLIENT.id, nonce ? { nonce } : {}),
        token_type: 'Bearer',
        expires_in: this.lifetime,
      },
    ];
  }
}

/** The token that an exchange of `assertion` ends with. */
export const exchangedFor = (assertion: string): string => `exchanged(${assertion})`;
/** The same for the standard token exchange. */
export const tradedFor = (subject: string): string => `traded(${subject})`;

/** Whether the app proved who it is, in either of the two ways a client may. */
function knows(req: IncomingMessage, form: URLSearchParams): boolean {
  const [kind, value = ''] = (req.headers.authorization ?? '').split(' ');
  if (kind !== 'Basic') return form.get('client_secret') === CLIENT.secret;
  const [id, secret] = Buffer.from(value, 'base64').toString().split(':').map(decodeURIComponent);
  return id === CLIENT.id && secret === CLIENT.secret;
}
