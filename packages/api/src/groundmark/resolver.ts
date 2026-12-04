import { logger } from '@librechat/data-schemas';
import { PrincipalType, groundmarkConfigSchema, stripAgentIdSuffix } from 'librechat-data-provider';
import type { TGroundmarkIdentity, TGroundmarkOperation } from 'librechat-data-provider';
import type { GroundmarkSigner } from './signature';
import type { GroundmarkKeyResult } from './keys';
import { createEd25519Signer } from './signature';
import { loadGroundmarkKey } from './keys';

/**
 * Decides whether a request may be signed with a Groundmark identity, and with which: the agent
 * must be bound to an identity, the destination must be one of its audiences over HTTPS, the
 * request's method and path must be allowed, and the LibreChat user running the agent must be on
 * its `allow` list.
 *
 * The allow-list is the control that keeps a linked supplier account from being reachable by
 * everyone an agent is shared with: the supplier sees the agent, not the user.
 */

export type GroundmarkResolveCode =
  /** No identity is bound to this agent. */
  | 'no_identity'
  /** The agent has an identity, but not for this destination. */
  | 'audience_not_allowed'
  /** More than one identity binds this agent to this destination. */
  | 'ambiguous_identity'
  /** The destination is allowed, but not this method and path. */
  | 'operation_not_allowed'
  /** Signatures are only sent over HTTPS. */
  | 'insecure_transport'
  /** The run has no LibreChat user to check. */
  | 'no_user'
  /** The user is not on the identity's allow-list. */
  | 'user_not_allowed'
  /** The identity's private key could not be loaded. */
  | 'key_unavailable';

export type GroundmarkResolution =
  | { ok: true; value: { identity: TGroundmarkIdentity; signer: GroundmarkSigner } }
  | { ok: false; error: { code: GroundmarkResolveCode; message: string } };

/** A principal as `getUserPrincipals` reports it; ids may be ObjectIds. */
export type GroundmarkPrincipal = {
  principalType: string;
  principalId?: string | { toString(): string };
};

/** The user a run belongs to. The role is not taken from here: it is read at each signature, so
 * a role removed mid-run stops signing at once. */
export type GroundmarkUser = {
  id: string;
  idOnTheSource?: string | null;
};

export type GroundmarkResolverDeps = {
  /** The `groundmark` section of the app config; validated again here. */
  config: unknown;
  getUserPrincipals: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<GroundmarkPrincipal[]>;
  loadKey?: (identity: TGroundmarkIdentity) => Promise<GroundmarkKeyResult>;
};

export type GroundmarkResolveRequest = {
  agentId: string;
  /** The LibreChat user the agent is running for. */
  user?: GroundmarkUser | null;
  /** The HTTP method the request will be sent with. */
  method: string;
  /** The absolute URL the request will be sent to, query included. */
  url: string;
  /** The OpenAPI `operationId` being called, for log messages only: the Action spec is editable,
   * so it never decides what may be signed. */
  operation?: string;
};

/** The outcome of the checks alone, before any key is loaded. */
export type GroundmarkPermission =
  | { ok: true; value: { identity: TGroundmarkIdentity } }
  | { ok: false; error: { code: GroundmarkResolveCode; message: string } };

export type GroundmarkResolver = {
  /** Identities bound to an agent, for showing in the builder; no key material. */
  identitiesFor(agentId: string): TGroundmarkIdentity[];
  /** Every check, then the identity's signer: what a request about to be sent goes through. */
  resolve(request: GroundmarkResolveRequest): Promise<GroundmarkResolution>;
  /**
   * Whether a tool could ever be signed for this user, used to leave unsignable tools out when an
   * agent loads. `url` is built from the spec's path template, and a `{name}` segment in it is taken
   * to match anything, since its value is not known yet. Pass `principals` to share one lookup
   * across the tools of a load. `resolve` still decides each call.
   */
  permits(
    request: GroundmarkResolveRequest,
    principals?: GroundmarkPrincipal[],
  ): Promise<GroundmarkPermission>;
};

const refuse = (
  code: GroundmarkResolveCode,
  message: string,
): { ok: false; error: { code: GroundmarkResolveCode; message: string } } => ({
  ok: false,
  error: { code, message },
});

/** A path segment that still holds an OpenAPI `{name}` template, whole (`{id}`) or embedded
 * (`prefix-{id}`), as `URL` percent-encodes it. */
const templateSegment = /(?:\{|%7B)[^/]*?(?:\}|%7D)/i;

function targetOf(url: string): { host: string; protocol: string; pathname: string } | null {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname.toLowerCase().replace(/\.$/, ''),
      protocol: parsed.protocol,
      pathname: parsed.pathname,
    };
  } catch {
    return null;
  }
}

/** Whether an allowed literal segment could be what a spec segment with an embedded template,
 * such as `prefix-{id}`, becomes once its parameter is filled in. */
function templateMatches(templated: string, allowed: string): boolean {
  const pattern = templated
    .split(/(?:\{|%7B)[^/]*?(?:\}|%7D)/i)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.+');
  return new RegExp(`^${pattern}$`).test(allowed);
}

/**
 * Whether a request matches an allowed operation: the same method, and a path with the same
 * segments, where a `{name}` segment matches any one non-empty segment. The path compared is the
 * normalized one `URL` produces, which is the path sent, so `..` in a parameter cannot reach
 * another route.
 */
export function matchesOperation(
  operation: TGroundmarkOperation,
  method: string,
  pathname: string,
  options: { template?: boolean } = {},
): boolean {
  if (operation.method !== method.toUpperCase()) {
    return false;
  }
  const allowed = operation.path.split('/');
  const actual = pathname.split('/');
  return (
    allowed.length === actual.length &&
    allowed.every((part, index) => {
      if (options.template && templateSegment.test(actual[index])) {
        return /^\{[^}]+\}$/.test(part) || templateMatches(actual[index], part);
      }
      return /^\{[^}]+\}$/.test(part) ? actual[index].length > 0 : part === actual[index];
    })
  );
}

/** Whether any of the user's principals is on the identity's allow-list. */
function isAllowed(identity: TGroundmarkIdentity, principals: GroundmarkPrincipal[]): boolean {
  /** User and group ids are hex ObjectIds, which `toString()` gives in lowercase; config may be
   * written in either case. Role names keep theirs. */
  const key = (type: string, id: string) =>
    `${type}:${type === PrincipalType.ROLE ? id : id.toLowerCase()}`;
  const held = new Set<string>();
  for (const { principalType, principalId } of principals) {
    if (
      principalId != null &&
      (principalType === PrincipalType.USER ||
        principalType === PrincipalType.GROUP ||
        principalType === PrincipalType.ROLE)
    ) {
      held.add(key(principalType, principalId.toString()));
    }
  }
  return identity.allow.some(({ type, id }) => held.has(key(type, id)));
}

export function createGroundmarkResolver(deps: GroundmarkResolverDeps): GroundmarkResolver {
  /** The section was validated when librechat.yaml loaded; parsing again gives full types and
   * refuses to run on a config that skipped that path. */
  const { identities } = groundmarkConfigSchema.parse(deps.config ?? {});
  const loadKey = deps.loadKey ?? ((identity) => loadGroundmarkKey(identity));
  /** A key loader's own refusal, whose message is written to be safe to report. */
  class KeyRefusal extends Error {}
  const signers = new Map<string, Promise<GroundmarkSigner>>();

  /** An agent in an added conversation runs as `agent_x____1`; its bindings are the saved
   * agent's. Only saved `agent_…` ids can be bound, so ephemeral agents still match nothing. */
  const identitiesFor = (agentId: string) => {
    const saved = stripAgentIdSuffix(agentId);
    return identities.filter((identity) => identity.agents.includes(saved));
  };

  async function signerFor(identity: TGroundmarkIdentity): Promise<GroundmarkResolution> {
    let pending = signers.get(identity.id);
    if (!pending) {
      pending = loadKey(identity).then((result) => {
        if (!result.ok) {
          throw new KeyRefusal(result.error.message);
        }
        return createEd25519Signer({
          domain: identity.domain,
          kid: identity.kid,
          privateKey: result.value,
        });
      });
      signers.set(identity.id, pending);
      /** A failed load is not cached: the next call tries again once the key is in place. */
      pending.catch(() => signers.delete(identity.id));
    }
    try {
      return { ok: true, value: { identity, signer: await pending } };
    } catch (error) {
      if (error instanceof KeyRefusal) {
        return refuse('key_unavailable', error.message);
      }
      /** Anything else came from a loader or KMS client and may carry provider details. */
      logger.error(`[Groundmark] ${identity.id}: loading the signing key failed`, error);
      return refuse('key_unavailable', `${identity.id}: key not loaded`);
    }
  }

  async function check(
    request: GroundmarkResolveRequest,
    options: { template?: boolean; principals?: GroundmarkPrincipal[] } = {},
  ): Promise<GroundmarkPermission> {
    const bound = identitiesFor(request.agentId);
    if (bound.length === 0) {
      return refuse('no_identity', `agent ${request.agentId} has no Groundmark identity`);
    }
    const target = targetOf(request.url);
    if (!target) {
      return refuse('audience_not_allowed', 'the request URL cannot be parsed');
    }
    if (target.protocol !== 'https:') {
      return refuse('insecure_transport', 'Groundmark signatures are only sent over HTTPS');
    }
    const matches = bound.filter((identity) =>
      identity.audiences.some((audience) => audience.domain === target.host),
    );
    if (matches.length === 0) {
      return refuse(
        'audience_not_allowed',
        `no identity of agent ${request.agentId} may sign for ${target.host}`,
      );
    }
    if (matches.length > 1) {
      return refuse(
        'ambiguous_identity',
        `${matches.length} identities bind agent ${request.agentId} to ${target.host}`,
      );
    }
    const [identity] = matches;
    const audience = identity.audiences.find((entry) => entry.domain === target.host)!;
    if (
      audience.operations &&
      !audience.operations.some((operation) =>
        matchesOperation(operation, request.method, target.pathname, options),
      )
    ) {
      const label = request.operation ? ` (${request.operation})` : '';
      return refuse(
        'operation_not_allowed',
        `${identity.id} may not sign ${request.method.toUpperCase()} ${target.pathname}${label} for ${target.host}`,
      );
    }
    if (!request.user?.id) {
      return refuse('no_user', 'the run has no LibreChat user to check against the allow-list');
    }
    const principals =
      options.principals ??
      (await deps.getUserPrincipals({
        userId: request.user.id,
        /** `undefined` makes getUserPrincipals read the current role rather than one captured when
         * the tools loaded, so revoking a role takes effect on the next call. */
        role: undefined,
        /** `undefined` makes getUserPrincipals look the external id up; `null` means none. */
        idOnTheSource: request.user.idOnTheSource,
      }));
    if (!isAllowed(identity, principals)) {
      return refuse(
        'user_not_allowed',
        `user ${request.user.id} is not allowed to use identity ${identity.id}`,
      );
    }
    return { ok: true, value: { identity } };
  }

  async function resolve(request: GroundmarkResolveRequest): Promise<GroundmarkResolution> {
    const permission = await check(request);
    return permission.ok ? signerFor(permission.value.identity) : permission;
  }

  async function permits(
    request: GroundmarkResolveRequest,
    principals?: GroundmarkPrincipal[],
  ): Promise<GroundmarkPermission> {
    return check(request, { template: true, principals });
  }

  return { identitiesFor, resolve, permits };
}
