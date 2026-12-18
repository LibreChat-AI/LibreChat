import { z } from 'zod';
import { getDomain } from 'tldts';
import { lookup } from 'node:dns/promises';
import {
  splitMCPToolKey,
  normalizeServerName,
  MCP_TOOLS_CEILING,
  ResourceType,
  ListingErrorCodes,
  MCPServerUserInputSchema,
} from 'librechat-data-provider';
import type { ListingCapability } from 'librechat-data-provider';
import type { MarketplaceKind, Projection, KindResult, KindFailure } from './types';
import type { ServerRequest } from '~/types';
import { extractPromptContent } from '~/protection/adapters/submissions';
import { isMCPDomainAllowed, resolveHostnameSSRF } from '~/auth/domain';
import { scanListingContent, hasRandomToken } from '../scan';
import { buildCard, withOrigin } from './types';

/**
 * The MCP server payload. Only remote transports, only user-held credentials: the installer
 * brings their own key (`apiKey.source: 'user'`) or signs in through OAuth. Nothing an author
 * holds (an admin key, a client secret, literal headers, environment, a command) is carried.
 */
export type MCPServerPayload = {
  type: 'streamable-http' | 'sse';
  url: string;
  title: string;
  /** Only names from the publisher's connected source, included in preview and review. */
  tools?: string[];
  description?: string;
  apiKey?: {
    source: 'user';
    authorization_type: 'basic' | 'bearer' | 'custom';
    custom_header?: string;
  };
  oauth?: {
    authorization_url?: string;
    token_url?: string;
    scope?: string;
    /** Only a public client's id; a confidential client cannot be published. */
    client_id?: string;
  };
};

const httpsOrHttp = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https?:\/\//i.test(value), 'http(s) only');

export const mcpServerPayloadSchema: z.ZodType<MCPServerPayload> = z
  .object({
    type: z.enum(['streamable-http', 'sse']),
    url: httpsOrHttp,
    tools: z.array(z.string().min(1)).max(MCP_TOOLS_CEILING).optional(),
    title: z.string().min(1).max(256),
    description: z.string().max(2000).optional(),
    apiKey: z
      .object({
        source: z.literal('user'),
        authorization_type: z.enum(['basic', 'bearer', 'custom']),
        custom_header: z.string().min(1).max(128).optional(),
      })
      .strict()
      .optional(),
    oauth: z
      .object({
        authorization_url: httpsOrHttp.optional(),
        token_url: httpsOrHttp.optional(),
        scope: z.string().max(1024).optional(),
        client_id: z.string().max(512).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** The stored config fields projection reads; secrets are read only to refuse them. */
export interface ListingMCPSource {
  serverName?: string;
  author?: { toString(): string } | null;
  /** Set on a server the marketplace materialized from a listing. */
  listingId?: { toString(): string } | null;
  config?: {
    type?: string;
    url?: string;
    requiresOAuth?: boolean;
    title?: string;
    description?: string;
    apiKey?: { source?: string; authorization_type?: string; custom_header?: string };
    oauth?: {
      authorization_url?: string;
      token_url?: string;
      scope?: string;
      client_id?: string;
      client_secret?: string;
    };
    headers?: Record<string, string>;
    requestHeaders?: Record<string, string>;
    obo?: unknown;
    command?: unknown;
  };
}

export interface MCPServerKindDeps {
  getMCPManager: () =>
    | {
        getServerToolFunctions: (
          userId: string,
          serverName: string,
        ) => Promise<Record<string, { serverToolName?: string }> | null>;
      }
    | undefined
    | null;
  findMCPServerByObjectId: (id: string) => Promise<ListingMCPSource | null>;
}

const fail = (code: KindFailure['code'], path?: string): { ok: false; error: KindFailure } => ({
  ok: false,
  error: { code, path },
});

/** The header a custom API key is sent in when none is named, as user servers do. */
const DEFAULT_API_KEY_HEADER = 'X-Api-Key';

/** Headers the user-key transform writes from `apiKey`; any other header is an author literal. */
function generatedHeader(name: string, apiKey: NonNullable<ListingMCPSource['config']>['apiKey']) {
  const lower = name.toLowerCase();
  if (!apiKey) {
    return false;
  }
  return apiKey.authorization_type === 'custom'
    ? lower === (apiKey.custom_header ?? DEFAULT_API_KEY_HEADER).toLowerCase()
    : lower === 'authorization';
}

/** Whether a path segment or query value of the URL looks like a random token. */
function urlCarriesToken(value: string): boolean {
  try {
    const url = new URL(value);
    const parts = [...url.pathname.split('/'), ...[...url.searchParams.values()]];
    return parts.some((part) => {
      let text = part;
      try {
        text = decodeURIComponent(part);
      } catch {
        /* an undecodable part is checked as written */
      }
      return hasRandomToken(text);
    });
  } catch {
    return false;
  }
}

/** Named fields only, with every author-held credential refused rather than dropped. */
export function projectMCPServer(source: ListingMCPSource): KindResult<Projection> {
  const config = source.config ?? {};
  /** `http` is the user-server alias of streamable HTTP; listings store the canonical name. */
  const type = (config.type as string | undefined) === 'http' ? 'streamable-http' : config.type;
  if (type !== 'streamable-http' && type !== 'sse') {
    return fail(ListingErrorCodes.TRANSPORT_UNSUPPORTED, 'type');
  }
  if (config.command !== undefined) {
    return fail(ListingErrorCodes.TRANSPORT_UNSUPPORTED, 'command');
  }
  if (config.obo !== undefined) {
    return fail(ListingErrorCodes.FIELD_UNSUPPORTED, 'obo');
  }
  if (config.apiKey && config.apiKey.source !== 'user') {
    return fail(ListingErrorCodes.FIELD_UNSUPPORTED, 'apiKey.source');
  }
  if (Object.keys(config.requestHeaders ?? {}).length > 0) {
    return fail(ListingErrorCodes.FIELD_UNSUPPORTED, 'requestHeaders');
  }
  for (const name of Object.keys(config.headers ?? {})) {
    if (!generatedHeader(name, config.apiKey)) {
      return fail(ListingErrorCodes.FIELD_UNSUPPORTED, `headers.${name}`);
    }
  }
  /** A key or password in the URL is the publisher's own credential: installers bring theirs. */
  if (
    typeof config.url === 'string' &&
    scanListingContent({ url: config.url }, []).blocked.length
  ) {
    return fail(ListingErrorCodes.SECRET_DETECTED, 'url');
  }
  /** A long random path segment or query value is a credential carried in the URL. */
  if (typeof config.url === 'string' && urlCarriesToken(config.url)) {
    return fail(ListingErrorCodes.SECRET_DETECTED, 'url');
  }
  /** A `{{VAR}}` user variable needs a declaration the payload cannot carry, so installers could not resolve it. */
  if (typeof config.url === 'string' && /\{\{|%7B%7B/i.test(config.url)) {
    return fail(ListingErrorCodes.FIELD_UNSUPPORTED, 'url');
  }
  const oauth = config.oauth;
  for (const field of ['authorization_url', 'token_url', 'scope', 'client_id'] as const) {
    const value = oauth?.[field];
    if (typeof value === 'string' && /\{\{|%7B%7B/i.test(value)) {
      return fail(ListingErrorCodes.FIELD_UNSUPPORTED, `oauth.${field}`);
    }
  }
  /**
   * A confidential client's secret is the publisher's and is never published, and installers have
   * no way to bring their own, so such a server could never sign in: it is refused instead.
   */
  if (oauth?.client_secret) {
    return fail(ListingErrorCodes.FIELD_UNSUPPORTED, 'oauth.client_secret');
  }
  const parsed = mcpServerPayloadSchema.safeParse({
    type,
    url: config.url,
    title: config.title ?? source.serverName,
    ...(config.description ? { description: config.description } : {}),
    ...(config.apiKey
      ? {
          apiKey: {
            source: 'user',
            authorization_type: config.apiKey.authorization_type,
            ...(config.apiKey.custom_header ? { custom_header: config.apiKey.custom_header } : {}),
          },
        }
      : {}),
    ...(oauth
      ? {
          oauth: {
            ...(oauth.authorization_url ? { authorization_url: oauth.authorization_url } : {}),
            ...(oauth.token_url ? { token_url: oauth.token_url } : {}),
            ...(oauth.scope ? { scope: oauth.scope } : {}),
            ...(oauth.client_id && !oauth.client_secret ? { client_id: oauth.client_id } : {}),
          },
        }
      : {}),
  });
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.') || 'payload';
    return fail(ListingErrorCodes.INVALID, path);
  }
  /** What materializes must be a config a user could have created by hand. */
  if (!MCPServerUserInputSchema.safeParse(parsed.data).success) {
    return fail(ListingErrorCodes.INVALID, 'payload');
  }
  return { ok: true, value: { payload: parsed.data, files: [] } };
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

const endpointOf = (url?: string): { host: string; port: string; target: string } | null => {
  try {
    if (!url) {
      return null;
    }
    const parsed = new URL(url);
    return {
      /** `URL` keeps IPv6 brackets; resolvers and the SSRF guard want the bare address. */
      host: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
      port: parsed.port || DEFAULT_PORTS[parsed.protocol] || '',
      /** Scheme, host, port and path: a change to any of them is a different endpoint. */
      target: `${parsed.origin.toLowerCase()}${parsed.pathname}`,
    };
  } catch {
    return null;
  }
};

/** Every endpoint a payload reaches: the server and its OAuth endpoints, with their ports. */
export function payloadHosts(
  payload: MCPServerPayload,
): Array<{ path: string; host: string; port: string; target: string }> {
  const hosts: Array<{ path: string; host: string; port: string; target: string }> = [];
  const add = (path: string, url?: string) => {
    const endpoint = endpointOf(url);
    if (endpoint) {
      hosts.push({ path, ...endpoint });
    }
  };
  add('url', payload.url);
  add('oauth.authorization_url', payload.oauth?.authorization_url);
  add('oauth.token_url', payload.oauth?.token_url);
  return hosts;
}

/** Whether an OAuth host sits off the server's registrable domain, or has none (an IP). */
export function offDomain(server: string, host: string): boolean {
  /** Private suffixes (`github.io`, `vercel.app`) are registrable boundaries: tenants there are different owners. */
  const home = getDomain(server, { allowPrivateDomains: true });
  return !home || getDomain(host, { allowPrivateDomains: true }) !== home;
}

/**
 * Network and OAuth hosts, and whether the installer needs credentials. A new host is a
 * widening, so a version that points elsewhere goes back to review; an OAuth host outside the
 * server's own domain is listed separately so the reviewer sees it next to the server host.
 */
export function mcpServerCapabilities(payload: MCPServerPayload): ListingCapability[] {
  const capabilities = new Set<ListingCapability>();
  for (const { path, target } of payloadHosts(payload)) {
    capabilities.add(path === 'url' ? `network:${target}` : `oauth:${target}`);
  }
  /** An OAuth endpoint off the server's registrable domain, or with no registrable domain (an IP), needs a moderator. */
  const [server, ...endpoints] = payloadHosts(payload);
  for (const { host } of endpoints) {
    if (!server || offDomain(server.host, host)) {
      capabilities.add(`oauthMismatch:${host}`);
    }
  }
  if (payload.apiKey || payload.oauth) {
    capabilities.add('needsCredentials');
  }
  return [...capabilities];
}

/**
 * Capabilities inspection revealed beyond the payload: OAuth the server asks for without
 * declaring it, with the endpoints it advertises. Empty when the payload already covered them.
 */
export function inspectedCapabilities(
  payload: MCPServerPayload,
  inspected: { requiresOAuth?: boolean; oauthMetadata?: Record<string, unknown> | null },
): ListingCapability[] {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const authorization_url =
    payload.oauth?.authorization_url ?? text(inspected.oauthMetadata?.authorization_endpoint);
  const token_url = payload.oauth?.token_url ?? text(inspected.oauthMetadata?.token_endpoint);
  /** Without an endpoint there is no OAuth to add: an empty one would read as needing credentials. */
  const found: MCPServerPayload =
    payload.oauth || authorization_url || token_url
      ? { ...payload, oauth: { authorization_url, token_url } }
      : payload;
  const credentials = inspected.requiresOAuth === true || inspected.oauthMetadata != null;
  const declared = new Set(mcpServerCapabilities(payload));
  return [
    ...mcpServerCapabilities(found),
    ...(credentials ? (['needsCredentials'] as const) : []),
  ].filter((capability) => !declared.has(capability));
}

/**
 * Resolves every host, failing closed: a name that does not resolve, or resolves to an address
 * the SSRF guard blocks, refuses the version, as does a host outside `mcpSettings.allowedDomains`.
 * The connect-time guards still apply on every connection; this keeps a listing from pointing at
 * an internal address in the first place.
 */
export async function checkPayloadHosts(
  payload: MCPServerPayload,
  settings: { allowedDomains?: string[] | null; allowedAddresses?: string[] | null } = {},
  resolve: (host: string) => Promise<unknown> = (host) => lookup(host, { all: true }),
): Promise<KindFailure | null> {
  if (!(await isMCPDomainAllowed(payload, settings.allowedDomains, settings.allowedAddresses))) {
    return { code: ListingErrorCodes.HOST_UNRESOLVED, path: 'url' };
  }
  for (const { path, host, port } of payloadHosts(payload)) {
    try {
      await resolve(host);
    } catch {
      return { code: ListingErrorCodes.HOST_UNRESOLVED, path };
    }
    /** An `allowedAddresses` entry may name a port, so the check needs the endpoint's port. */
    if (await resolveHostnameSSRF(host, settings.allowedAddresses, port)) {
      return { code: ListingErrorCodes.HOST_UNRESOLVED, path };
    }
  }
  return null;
}

type MCPSettingsRequest = ServerRequest & {
  config?: { mcpSettings?: { allowedDomains?: string[]; allowedAddresses?: string[] } | null };
};

export function createMCPServerKind(deps: MCPServerKindDeps): MarketplaceKind {
  return {
    kind: 'mcpServer',
    resourceType: ResourceType.MCPSERVER,
    schema: mcpServerPayloadSchema,
    async load(context, id) {
      const server = await deps.findMCPServerByObjectId(id);
      if (!server) {
        return fail(ListingErrorCodes.SOURCE_UNAVAILABLE);
      }
      const projected = projectMCPServer(server);
      if (!projected.ok) {
        return projected;
      }
      /** A deployment without `mcpSettings` resolves it to null; treat that as no allowlist. */
      const settings = (context.req as MCPSettingsRequest).config?.mcpSettings ?? {};
      const refused = await checkPayloadHosts(
        projected.value.payload as MCPServerPayload,
        settings,
      );
      if (refused) {
        return { ok: false, error: refused };
      }
      const { config, serverName } = server;
      if (config?.apiKey || config?.requiresOAuth || config?.oauth) {
        const userId = context.req.user?.id;
        const catalog =
          userId && serverName
            ? await deps.getMCPManager()?.getServerToolFunctions(userId, serverName)
            : null;
        if (!catalog || !serverName) {
          return fail(ListingErrorCodes.CATALOG_REQUIRED);
        }
        const names = [normalizeServerName(serverName)];
        projected.value.requirePreview = true;
        projected.value.payload.tools = Object.entries(catalog)
          .map(([key, tool]) => tool.serverToolName ?? splitMCPToolKey(key, names)[0])
          .sort();
      }
      return withOrigin(projected, server);
    },
    capabilities: ({ payload }) => mcpServerCapabilities(payload as MCPServerPayload),
    card({ payload }, input, base) {
      return buildCard(
        {
          name: String(payload.title),
          summary: typeof payload.description === 'string' ? payload.description : undefined,
        },
        input,
        base,
      );
    },
    /** The filters have no MCP metadata source; the title and description read as prompt text. */
    cardFragments(card) {
      return extractPromptContent({
        name: card.name,
        category: card.category,
        prompt: [card.summary, ...card.tags].join(' '),
      });
    },
    fragments({ payload }) {
      return extractPromptContent({
        name: String(payload.title),
        category: '',
        prompt: typeof payload.description === 'string' ? payload.description : '',
      });
    },
  };
}
