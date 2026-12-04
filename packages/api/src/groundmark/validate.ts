import {
  AuthTypeEnum,
  groundmarkConfigSchema,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { TGroundmarkIdentity, TGroundmarkIdentitySummary } from 'librechat-data-provider';
import type { GroundmarkKeyResult } from './keys';
import { ed25519Thumbprint } from './signature';
import { loadGroundmarkKey } from './keys';

/**
 * Save-time check for an Action set to Groundmark auth: some identity must bind this agent to the
 * spec's server over HTTPS. Without one, every call would be refused, so the editor hears it when
 * saving rather than when a user first runs the agent. Who may use the identity is a run-time
 * question and is not checked here: the person editing the agent need not be on its allow-list.
 */

export type GroundmarkActionCheckCode =
  /** No identity in librechat.yaml lists this agent. */
  | 'no_identity'
  /** The agent has an identity, but none lists the spec's server as an audience. */
  | 'audience_not_allowed'
  /** More than one identity binds the agent to the server. */
  | 'ambiguous_identity'
  /** Signatures are only sent over HTTPS. */
  | 'insecure_transport'
  /** The spec has no usable server URL. */
  | 'invalid_spec';

export type GroundmarkActionCheck =
  | { ok: true; identity?: TGroundmarkIdentity }
  | { ok: false; code: GroundmarkActionCheckCode; message: string };

export function validateGroundmarkAction(params: {
  auth?: { type?: string | null } | null;
  rawSpec?: string | null;
  agentId: string;
  /** `appConfig.groundmark`. */
  config: unknown;
}): GroundmarkActionCheck {
  if (params.auth?.type !== AuthTypeEnum.Groundmark) {
    return { ok: true };
  }
  const parsed = groundmarkConfigSchema.safeParse(params.config ?? {});
  const bound = parsed.success
    ? parsed.data.identities.filter((identity) => identity.agents.includes(params.agentId))
    : [];
  if (bound.length === 0) {
    return {
      ok: false,
      code: 'no_identity',
      message:
        'This agent has no Groundmark identity. An administrator assigns one in librechat.yaml.',
    };
  }

  const spec = params.rawSpec ? validateAndParseOpenAPISpec(params.rawSpec) : undefined;
  let server: URL | undefined;
  try {
    server = spec?.serverUrl ? new URL(spec.serverUrl) : undefined;
  } catch {
    server = undefined;
  }
  if (!server) {
    return {
      ok: false,
      code: 'invalid_spec',
      message: 'A Groundmark Action needs an OpenAPI spec with a server URL.',
    };
  }
  if (server.protocol !== 'https:') {
    return {
      ok: false,
      code: 'insecure_transport',
      message: 'Groundmark signatures are only sent over HTTPS; the spec server must use https://.',
    };
  }

  const host = server.hostname.toLowerCase().replace(/\.$/, '');
  const matches = bound.filter((identity) =>
    identity.audiences.some((audience) => audience.domain === host),
  );
  if (matches.length === 0) {
    return {
      ok: false,
      code: 'audience_not_allowed',
      message: `This agent's Groundmark identity may not sign requests to ${host}.`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'ambiguous_identity',
      message: `More than one Groundmark identity binds this agent to ${host}.`,
    };
  }
  return { ok: true, identity: matches[0] };
}

/**
 * The identities bound to an agent, for the agent builder. Each key is loaded to report its
 * thumbprint, so an editor can compare it with the `_agentid` record and with what the supplier
 * shows on the link.
 */
export async function describeGroundmarkIdentities(params: {
  agentId: string;
  config: unknown;
  loadKey?: (identity: TGroundmarkIdentity) => Promise<GroundmarkKeyResult>;
}): Promise<TGroundmarkIdentitySummary[]> {
  const parsed = groundmarkConfigSchema.safeParse(params.config ?? {});
  if (!parsed.success) {
    return [];
  }
  const loadKey = params.loadKey ?? ((identity) => loadGroundmarkKey(identity));
  const bound = parsed.data.identities.filter((identity) =>
    identity.agents.includes(params.agentId),
  );
  return Promise.all(
    bound.map(async (identity) => {
      let thumbprint: string | null = null;
      try {
        const key = await loadKey(identity);
        thumbprint = key.ok ? ed25519Thumbprint(key.value) : null;
      } catch {
        thumbprint = null;
      }
      return {
        id: identity.id,
        domain: identity.domain,
        kid: identity.kid,
        keyid: identity.kid ? `${identity.domain}#${identity.kid}` : identity.domain,
        thumbprint,
        audiences: identity.audiences.map((audience) => ({
          domain: audience.domain,
          operations: audience.operations?.map(({ method, path }) => `${method} ${path}`),
        })),
      };
    }),
  );
}
