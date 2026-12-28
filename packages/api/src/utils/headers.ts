import type { AnthropicClientOptions } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type { RequestBody, RequestUser, RunLLMConfig } from '~/types';
import { resolveHeaders, processAgentPlaceholders, toHeaderText } from './env';
import { setResolvedHeaders } from '~/endpoints/environment';

const TENANT_ID_HEADER_PLACEHOLDERS = [
  '{{LIBRECHAT_USER_TENANTID}}',
  '{{LIBRECHAT_USER_TENANT_ID}}',
] as const;

/**
 * The media type of a `Content-Type` header — the lowercased `type/subtype` pair with any
 * parameters stripped, or `''` when the header is absent or empty.
 *
 * Substring-matching the raw header is wrong in both directions. A `text/plain;
 * boundary=text/event-stream` value contains the SSE type without being one, and a
 * `TEXT/EVENT-STREAM` value is one without containing it in the expected case. Callers
 * classifying a response by its type must compare against this, not the raw header.
 */
export function mediaTypeEssence(header: string | null | undefined): string {
  if (!header) {
    return '';
  }
  return (header.split(';', 1)[0] ?? '').trim().toLowerCase();
}

/** Comma-unions two header values (deduped, trimmed), e.g. `anthropic-beta`. */
function unionCsv(a: string, b: string): string {
  const values = [a, b]
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return Array.from(new Set(values)).join(',');
}

/**
 * Merges two header maps, with `override` winning on key collisions. Matching is
 * case-insensitive (HTTP header names are), so an `override` key replaces any
 * case variant from `base` rather than leaving both names in the output (which
 * clients may collapse, breaking auth or protocol headers); the `override`
 * casing is kept. The `anthropic-beta` header is special-cased: values from both
 * sides are comma-unioned (deduped) so a custom beta coexists with
 * provider-managed betas instead of clobbering them.
 *
 * Used both to layer endpoint headers over global (`endpoints.all`) headers and
 * to attach admin-configured custom headers beneath provider-managed headers
 * (auth/version/beta), so the provider integration's own headers always win.
 *
 * @returns the merged map, or `undefined` when neither side has any headers.
 */
export function mergeHeaders(
  base?: Record<string, string>,
  override?: Record<string, string>,
): Record<string, string> | undefined {
  if (!base && !override) {
    return undefined;
  }

  const merged: Record<string, string> = {};
  const baseKeyByLower = new Map<string, string>();
  if (base) {
    for (const [key, value] of Object.entries(base)) {
      const lower = key.toLowerCase();
      const existingKey = baseKeyByLower.get(lower);
      const nextValue =
        lower === 'anthropic-beta' && existingKey != null
          ? unionCsv(merged[existingKey], value)
          : value;
      if (existingKey != null && existingKey !== key) {
        delete merged[existingKey];
      }
      merged[key] = nextValue;
      baseKeyByLower.set(lower, key);
    }
  }
  if (!override) {
    return merged;
  }

  for (const [key, value] of Object.entries(override)) {
    const lower = key.toLowerCase();
    const existingKey = baseKeyByLower.get(lower);
    const nextValue =
      lower === 'anthropic-beta' && existingKey != null
        ? unionCsv(merged[existingKey], value)
        : value;

    if (existingKey != null && existingKey !== key) {
      delete merged[existingKey];
    }
    merged[key] = nextValue;
    baseKeyByLower.set(lower, key);
  }

  return merged;
}

/**
 * Removes configured header keys that collide case-insensitively with provider-managed `headers`
 * (keeping `anthropic-beta`, which `mergeHeaders` unions).
 */
export function filterUnshadowedHeaders(
  headers: Record<string, string>,
  configured: Record<string, string | undefined> | undefined,
): Record<string, string> | undefined {
  if (configured == null || Object.keys(configured).length === 0) {
    return undefined;
  }
  const providerNames = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(configured)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (!providerNames.has(lower) || lower === 'anthropic-beta') {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/**
 * Adds admin-configured headers, with user placeholders resolved, beneath a provider request's
 * own `headers`: on a (case-insensitive) name collision the provider header, e.g. the API key,
 * wins. Colliding configured headers are excluded before template resolution so a shadowed
 * credential placeholder cannot fail a request whose provider header overrides it. Returns
 * `headers` itself when nothing is configured.
 */
export function addConfiguredHeaders(
  headers: Record<string, string>,
  configured: Record<string, string> | undefined,
  user?: Partial<RequestUser>,
): Record<string, string> {
  const filtered = filterUnshadowedHeaders(headers, configured);
  if (filtered == null) {
    return headers;
  }
  const resolved = resolveHeaders({ headers: filtered, user, stripUnresolved: true });
  return mergeHeaders(resolved, headers) ?? headers;
}

type DefaultHeadersContainer = { defaultHeaders?: Record<string, string>; fetch?: unknown };
type CustomHeadersContainer = { customHeaders?: Record<string, string> };

function resolveTenantPlaceholders(
  headers: Record<string, string>,
  tenantId?: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      toHeaderText(
        TENANT_ID_HEADER_PLACEHOLDERS.reduce(
          (current, placeholder) => current.replaceAll(placeholder, () => tenantId ?? ''),
          value,
        ),
      ),
    ]),
  );
}

/**
 * Resolves model-header templates with the request-scoped tenant supplied by
 * the run host. Tenant substitution is intentionally scoped to model headers;
 * it does not widen the user fields exposed to other template consumers.
 */
export function resolveModelHeaders({
  headers,
  user,
  tenantId,
  body,
  agent,
  customUserVars,
}: {
  headers: Record<string, string> | undefined;
  user?: Partial<RequestUser> | { id: string };
  tenantId?: string;
  body?: RequestBody;
  agent?: Partial<Agent>;
  customUserVars?: Record<string, string>;
}): Record<string, string> {
  return resolveHeaders({
    headers,
    user,
    body,
    agent,
    customUserVars,
    stripUnresolved: true,
    beforeCredentialResolution: (placeholder) =>
      TENANT_ID_HEADER_PLACEHOLDERS.some((name) => name === placeholder)
        ? (tenantId ?? '')
        : undefined,
  });
}

/**
 * Header maps already resolved by `resolveConfigHeaders`. `resolveConfigHeaders`
 * mutates config objects in place, and the same initialized agent (hence the same
 * nested header objects) can flow through `buildAgentInput` more than once (root +
 * subagent, multiple parents). Resolving twice would run env expansion over values
 * already substituted with user/body data, violating the env-before-user invariant
 * documented in `resolveHeaders`. Tracking resolved maps makes resolution
 * idempotent across reuse. Keyed by object identity (per-request fresh objects), so
 * nothing carries across requests.
 */
const resolvedHeaderMaps = new WeakSet<object>();
const literalHeaderNames = new WeakMap<object, ReadonlySet<string>>();

/** Keep credential values out of the template resolver, even when they contain `${...}`. */
export function setLiteralHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  headers[name] = toHeaderText(value);
  const names = new Set(literalHeaderNames.get(headers));
  names.add(name);
  literalHeaderNames.set(headers, names);
}

const googleManagedHeaders = new WeakMap<object, ReadonlySet<string>>();

/** Retain header provenance while layering provider credentials over operator templates. */
export function mergeGoogleHeaders(
  configured?: Record<string, string>,
  managed?: Record<string, string>,
): Record<string, string> | undefined {
  const merged = mergeHeaders(configured, managed);
  if (merged) {
    googleManagedHeaders.set(
      merged,
      new Set(Object.keys(managed ?? {}).map((name) => name.toLowerCase())),
    );
  }
  return merged;
}

/**
 * Resolves placeholder templates in the outbound request headers of a built LLM
 * config, mutating it in place. Handles the OpenAI-compatible
 * `configuration.defaultHeaders` (OpenAI / Azure / custom) and the native
 * Anthropic `clientOptions.defaultHeaders` (including Vertex) carriers, plus
 * tenant and agent substitution in native Google `customHeaders`. Google's
 * credential and user templates resolve at initialization; provider-managed
 * authorization stays opaque during this final pass.
 *
 * Resolution runs at request time so request-body placeholders (e.g.
 * `{{LIBRECHAT_BODY_CONVERSATIONID}}`) resolve against the live request. It is a
 * no-op for header values without placeholders, and idempotent under config reuse.
 *
 * This is the last resolution pass before the outbound provider request, so any
 * placeholder still unresolved here (missing user context, a user without the
 * configured field) is stripped rather than forwarded as literal template text
 * the upstream could mistake for real user data.
 */
export function resolveConfigHeaders({
  llmConfig,
  user,
  tenantId,
  body,
  agent,
  customUserVars,
}: {
  /** Partial: this only reads the three provider header carriers, so
   *  callers with a bare ClientOptions (e.g. auxiliary generations like
   *  titles/activity labels) can resolve headers without assembling a
   *  full run config. */
  llmConfig?: Partial<RunLLMConfig> | null;
  user?: Partial<RequestUser> | { id: string };
  /** Authoritative request tenant used only for model-header templates. */
  tenantId?: string;
  body?: RequestBody;
  agent?: Partial<Agent>;
  customUserVars?: Record<string, string>;
}): void {
  if (llmConfig == null) {
    return;
  }

  const resolveOnce = (headers: Record<string, string>): Record<string, string> => {
    if (resolvedHeaderMaps.has(headers)) {
      return headers;
    }
    const literal = literalHeaderNames.get(headers);
    const templates = literal
      ? Object.fromEntries(Object.entries(headers).filter(([name]) => !literal.has(name)))
      : headers;
    const resolved = resolveModelHeaders({
      headers: templates,
      user,
      tenantId,
      body,
      agent,
      customUserVars,
    });
    if (literal) {
      for (const name of literal) {
        resolved[name] = headers[name];
      }
    }
    resolvedHeaderMaps.add(resolved);
    return resolved;
  };

  const configuration = llmConfig.configuration as DefaultHeadersContainer | undefined;
  if (configuration?.defaultHeaders != null) {
    configuration.defaultHeaders = resolveOnce(configuration.defaultHeaders);
    setResolvedHeaders(configuration.fetch, configuration.defaultHeaders);
  }

  const clientOptions = (llmConfig as AnthropicClientOptions).clientOptions as
    | DefaultHeadersContainer
    | undefined;
  if (clientOptions?.defaultHeaders != null) {
    clientOptions.defaultHeaders = resolveOnce(clientOptions.defaultHeaders);
    setResolvedHeaders(clientOptions.fetch, clientOptions.defaultHeaders);
  }

  const customHeadersContainer = llmConfig as CustomHeadersContainer;
  if (customHeadersContainer.customHeaders != null) {
    const headers = customHeadersContainer.customHeaders;
    if (!resolvedHeaderMaps.has(headers)) {
      const resolved = resolveTenantPlaceholders(headers, tenantId);
      const managed = googleManagedHeaders.get(headers);
      for (const [name, value] of Object.entries(headers)) {
        resolved[name] = toHeaderText(
          (managed?.has(name.toLowerCase()) ?? name.toLowerCase() === 'authorization')
            ? value
            : processAgentPlaceholders(resolved[name], agent ?? {}),
        );
      }
      customHeadersContainer.customHeaders = resolved;
      resolvedHeaderMaps.add(customHeadersContainer.customHeaders);
    }
  }
}
