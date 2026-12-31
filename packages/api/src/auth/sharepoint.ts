import jwt from 'jsonwebtoken';
import { Agent, fetch } from 'undici';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { DEFAULT_CLIENT_LIMITS, fileConfig, mbToBytes } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { Dispatcher } from 'undici';
import type { createOpenIDResponseDelivery } from './openid/delivery';
import type { OpenIDRequest, OpenIDUser } from './openid/types';
import { isOpenIDRefreshOwnershipError, createOpenIDRefreshOwnershipError } from './openid/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createSSRFSafeUndiciConnect } from './agent';

const graph = 'https://graph.microsoft.com';
const sharePointId = '00000003-0000-0ff1-ce00-000000000000';
const pickerScopes = new Set(['AllSites.Read', 'MyFiles.Read']);
const downloadScopes = new Set(['Files.Read', 'Files.Read.All', 'Sites.Read.All']);
const resourcePart = /^(?:[A-Z]|[a-z][A-Z])[A-Za-z0-9]*$/;
const resourceSegment = /^[A-Z][A-Za-z0-9]*$/;
const readOnlyAction = new Set(['Read', 'ReadBasic']);
const readOnlyQualifier = new Set(['All', 'Shared']);
const elevatedScope =
  /(?:Write|Manage(?!ment|d)|FullControl|Send|Create|Delete|Update(?!s)|Invite|Execute|AccessAsUser|Selected)/i;
const itemId = /^[A-Za-z0-9_!.-]{1,512}$/;
const sharePointHost = /^[a-z0-9-]+\.sharepoint\.com$/i;
const downloadHost = /^(?:[a-z0-9-]+\.sharepoint\.com|[a-z0-9-]+\.files\.1drv\.com)$/i;

type PickerRequest = Pick<Request, 'query'> & OpenIDRequest;
type Handler = (req: PickerRequest, res: Response) => Promise<unknown>;
type Token = { access_token: string; expires_in: number };
type Options = {
  enabled: boolean;
  reuse: boolean;
  base?: string;
  pickerScope?: string;
  graphScope?: string;
};
type PickerRejectionReason =
  | 'unverifiable_token'
  | 'unexpected_audience'
  | 'unexpected_roles'
  | 'missing_scp'
  | 'missing_configured_scopes'
  | 'disallowed_scopes';
type PickerRejection = {
  reason: PickerRejectionReason;
  unexpectedScopes?: string[];
};
type Dependencies = {
  options: () => Options;
  exchange: (user: OpenIDUser, assertion: string, scope: string) => Promise<Token>;
  deliver: ReturnType<typeof createOpenIDResponseDelivery>;
  assertGeneration: (
    tokens: NonNullable<OpenIDRequest['session']>['openidTokens'],
  ) => Promise<unknown>;
  clear: (req: PickerRequest, res: Response, user?: string, tenant?: string) => void;
  getConfig: () => Promise<Pick<AppConfig, 'fileConfig' | 'config'> | undefined>;
  log: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
  warn: (details: PickerRejection) => void;
  proxy: (target: string | URL) => Dispatcher | undefined;
  request?: typeof fetch;
};

function trustedUrl(value: string, host: RegExp): URL | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      host.test(url.hostname)
    ) {
      return url;
    }
  } catch {
    return;
  }
}

function pickerPolicy(options: Options) {
  const base = options.base && trustedUrl(options.base, sharePointHost);
  if (!base || !options.pickerScope) return;

  const requested = options.pickerScope.trim().split(/\s+/);
  const scopes = new Set<string>();
  for (const scope of requested) {
    const prefix = `${base.origin}/`;
    if (!scope.startsWith(prefix)) return;
    const permission = scope.slice(prefix.length);
    if (!pickerScopes.has(permission)) return;
    scopes.add(permission);
  }

  return { audience: base.origin, scope: requested.join(' '), scopes };
}

function isReadOnlyScope(scope: string): boolean {
  if (elevatedScope.test(scope)) {
    return false;
  }
  const [resource, action, qualifier, ...extra] = scope.split('.');
  if (extra.length > 0 || !resource || !readOnlyAction.has(action)) {
    return false;
  }
  if (qualifier !== undefined && !readOnlyQualifier.has(qualifier)) {
    return false;
  }
  const [first, ...rest] = resource.split('-');
  return resourcePart.test(first) && rest.every((part) => resourceSegment.test(part));
}

function checkPickerToken(
  token: string,
  policy: NonNullable<ReturnType<typeof pickerPolicy>>,
): PickerRejection | undefined {
  // The input is the trusted Entra exchange result, including on a cache hit. Inspect
  // the access token itself because requested scopes can differ from granted scopes.
  const claims = jwt.decode(token);
  if (!claims || typeof claims === 'string') {
    return { reason: 'unverifiable_token' };
  }
  if (claims.aud !== sharePointId && claims.aud !== policy.audience) {
    return { reason: 'unexpected_audience' };
  }
  if (claims.roles != null) {
    return { reason: 'unexpected_roles' };
  }
  if (typeof claims.scp !== 'string') {
    return { reason: 'missing_scp' };
  }

  const granted = new Set(claims.scp.trim().split(/\s+/).filter(Boolean));
  const unexpected = [...granted].filter(
    (scope) => !policy.scopes.has(scope) && !isReadOnlyScope(scope),
  );
  if (unexpected.length > 0) {
    return {
      reason: 'disallowed_scopes',
      unexpectedScopes: unexpected.slice(0, 50).map((scope) => scope.slice(0, 128)),
    };
  }
  if (![...policy.scopes].every((scope) => granted.has(scope))) {
    return { reason: 'missing_configured_scopes' };
  }
}

function graphScope(configured: string | undefined) {
  const prefix = `${graph}/`;
  const scopes = configured
    ?.trim()
    .split(/\s+/)
    .map((scope) => (scope.startsWith(prefix) ? scope.slice(prefix.length) : scope));
  return scopes?.every((scope) => downloadScopes.has(scope))
    ? scopes.map((scope) => `${prefix}${scope}`).join(' ')
    : undefined;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && itemId.test(value) && value !== '.' && value !== '..';
}

export function createSharePointHandlers(deps: Dependencies): {
  picker: Handler;
  download: Handler;
} {
  const request = deps.request ?? fetch;
  let direct: Agent | undefined;
  const dispatcher = (url: string | URL) =>
    deps.proxy(url) ?? (direct ??= new Agent({ connect: createSSRFSafeUndiciConnect() }));

  const handler = (action: 'picker' | 'download') => async (req: PickerRequest, res: Response) => {
    const reject = (status: number, message: string) => res.status(status).json({ message });
    const options = deps.options();
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!options.enabled) {
        return reject(403, 'SharePoint integration is disabled');
      }
      const user = req.user;
      if (!user?.openidId || user.provider !== 'openid') {
        return reject(403, 'SharePoint access requires Entra ID authentication');
      }
      if (!options.reuse) {
        return reject(403, 'SharePoint integration requires OpenID token reuse to be enabled');
      }

      const policy = pickerPolicy(options);
      if (!policy) {
        return reject(403, 'SharePoint picker permissions are not configured');
      }
      const { scopes, driveId, itemId } = req.query;
      const download = action === 'download';
      if (download) {
        if (!validId(driveId) || !validId(itemId)) {
          return reject(400, 'A valid SharePoint drive and item are required');
        }
      } else if (scopes == null) {
        return reject(400, 'SharePoint picker scope is required');
      } else if (scopes !== options.pickerScope) {
        return reject(403, 'SharePoint picker scope is not allowed');
      }

      const scope = download ? graphScope(options.graphScope) : policy.scope;
      if (!scope) {
        return reject(403, 'SharePoint download permissions are not configured');
      }

      const assertion = user.federatedTokens?.access_token;
      if (!assertion) {
        return reject(401, 'No federated access token available for token exchange');
      }
      const session = req.session?.openidTokens;
      const usesSession = session?.accessToken === assertion;
      const bearer = req.headers?.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (req.session && !usesSession && bearer !== assertion) {
        throw createOpenIDRefreshOwnershipError('OpenID session tokens are no longer available');
      }

      if (!download) {
        const issue: Parameters<Dependencies['deliver']>[1] = async (send) => {
          const token = await deps.exchange(user, assertion, scope);
          const rejection = checkPickerToken(token.access_token, policy);
          if (rejection) {
            deps.warn(rejection);
            return reject(403, 'Entra did not issue the configured SharePoint picker permissions');
          }
          return send(() =>
            res.json({
              access_token: token.access_token,
              token_type: 'Bearer',
              expires_in: token.expires_in,
              scope,
            }),
          );
        };
        return usesSession
          ? await deps.deliver({ res, openidTokens: session, context: 'sharePointPicker' }, issue)
          : await issue(async (send) => send());
      }

      // Fence download start against logout without holding the credential-delivery lease
      // during remote I/O or streaming a file. An already-started download may finish.
      if (usesSession) await deps.assertGeneration(session);
      const token = await deps.exchange(user, assertion, scope);
      if (res.destroyed) return;
      const config = await deps.getConfig();
      if (res.destroyed) return;
      const limit = config?.fileConfig?.serverFileSizeLimit;
      const bytes = limit == null ? fileConfig.serverFileSizeLimit : mbToBytes(limit);
      const abort = new AbortController();
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(
          config?.config?.clientLimits?.sharepointMs ?? DEFAULT_CLIENT_LIMITS.sharepointMs,
        ),
      ]);
      const close = () => abort.abort();
      res.once('close', close);
      try {
        const url = `${graph}/v1.0/drives/${driveId}/items/${itemId}/content`;
        let response = await request(url, {
          dispatcher: dispatcher(url),
          signal,
          redirect: 'manual',
          headers: { Authorization: `Bearer ${token.access_token}` },
        });

        if (response.status === 302) {
          const redirect = trustedUrl(response.headers.get('location') ?? '', downloadHost);
          await response.body?.cancel();
          if (!redirect) return reject(502, 'SharePoint file download failed');
          response = await request(redirect, {
            dispatcher: dispatcher(redirect),
            signal,
            redirect: 'error',
          });
        }
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel();
          return [403, 404].includes(response.status)
            ? reject(404, 'SharePoint file is unavailable')
            : reject(502, 'SharePoint file download failed');
        }

        const length = response.headers.get('content-length');
        if (length != null && Number(length) > bytes) {
          await response.body.cancel();
          return reject(413, 'SharePoint file exceeds the server upload limit');
        }
        let received = 0;
        const bound = new Transform({
          transform(chunk: Buffer, _encoding, next) {
            received += chunk.byteLength;
            next(
              received > bytes ? new Error('SharePoint file exceeds upload limit') : null,
              chunk,
            );
          },
        });
        const body = response.body;
        const start = () => {
          if (res.destroyed) return false;
          signal.throwIfAborted();
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', 'attachment');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          const type = response.headers.get('content-type');
          if (type) res.setHeader('X-SharePoint-Content-Type', type);
          res.flushHeaders();
          return true;
        };
        const started = usesSession
          ? await deps.deliver(
              { res: {}, openidTokens: session, context: 'sharePointDownload' },
              (send) => send(start),
            )
          : start();
        if (!started) return;

        return await pipeline(
          Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]),
          bound,
          res,
          { signal },
        );
      } finally {
        res.removeListener('close', close);
        abort.abort();
      }
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (isOpenIDRefreshOwnershipError(error)) {
        deps.clear(
          req,
          res,
          req.user?.id ?? req.user?._id?.toString(),
          req.session?.openidTokens?.tenantId,
        );
        return reject(401, 'OpenID session is no longer authorized');
      }
      deps.log(getSafeErrorMetadata(error));
      return reject(500, 'SharePoint integration request failed');
    }
  };

  return { picker: handler('picker'), download: handler('download') };
}
