import type { AnthropicClientOptions } from '@librechat/agents';
import type { OpenAIConfiguration } from '~/types';
import { toHeaderText } from '~/utils/sendable';

/**
 * The client libraries of OpenAI and Anthropic read an organization, a project, a token and extra
 * headers from the environment. Those settings are for the built-in endpoint of the provider. A
 * custom endpoint gets only what is configured for it, and so does an address from a user's own
 * settings: their clients are set up here without the variables.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type AnthropicOptions = NonNullable<AnthropicClientOptions['clientOptions']>;

/** What both libraries send by themselves, for a variable that replaced it. */
const LIBRARY_HEADERS: Readonly<Record<string, string>> = {
  accept: 'application/json',
  'content-type': 'application/json',
};

/**
 * The headers a variable holds, one `Name: value` a line. A name can be there more than once, and
 * its case decides which value the libraries send, so all of them are kept.
 */
function parseHeaders(value: string | undefined): Map<string, Set<string>> {
  const headers = new Map<string, Set<string>>();
  for (const line of value?.trim().split('\n') ?? []) {
    const colon = line.indexOf(':');
    try {
      const header = new Headers([
        [line.slice(0, Math.max(colon, 0)).trim(), line.slice(colon + 1).trim()],
      ]);
      for (const [name, text] of header) {
        headers.set(name, (headers.get(name) ?? new Set()).add(text));
      }
    } catch {
      /** Not a header: the library sends no request with it either. */
    }
  }
  return headers;
}

/**
 * The headers a client is configured with, by lowercase name. They are taken as they are: a
 * placeholder is filled in elsewhere, and what it was filled in with is no placeholder again.
 */
function getConfigured(headers: object | null | undefined): Map<string, string | undefined> {
  return new Map(
    Object.entries(headers ?? {}).map(([name, value]) => [
      name.toLowerCase(),
      typeof value === 'string' ? toHeaderText(value).trim() : undefined,
    ]),
  );
}

interface Wrapped {
  /** The configured headers, replaced once the placeholders of a request are filled in. */
  configured: ReturnType<typeof getConfigured>;
  /** The transport below, unset for the one the library uses by itself. */
  fetch: Fetch | undefined;
}

const wrappers = new WeakMap<object, Wrapped>();

/** Tells the `fetch` of a client the headers its placeholders were resolved to. */
export function setResolvedHeaders(fetch: unknown, headers: object): void {
  const wrapped = typeof fetch === 'function' ? wrappers.get(fetch) : undefined;
  if (wrapped) {
    wrapped.configured = getConfigured(headers);
  }
}

/** The transport below a `fetch` made here, which does not change where or how a request goes. */
export function getWrappedFetch(fetch: unknown): unknown {
  const wrapped = typeof fetch === 'function' ? wrappers.get(fetch) : undefined;
  return wrapped ? wrapped.fetch : fetch;
}

/**
 * `fetch` without the headers the library took from its `variable`, given as its value. The library
 * puts them over its own, so what `headers` or else `own` holds goes out in their place. A header
 * that is only configured with a placeholder, without a value for this user, is left out. A `fetch`
 * made here before is replaced, as `headers` and `own` are the newer ones. The Azure client sends its
 * key over a configured `api-key`.
 */
function withoutVariableHeaders(
  variable: string | undefined,
  transport: Fetch | undefined,
  headers: object | null | undefined,
  own: Record<string, string>,
): Fetch | undefined {
  const added = parseHeaders(variable);
  if (added.size === 0) {
    return transport;
  }
  const fetch = getWrappedFetch(transport) as Fetch | undefined;
  const wrapped: Wrapped = { configured: getConfigured(headers), fetch };
  const replaced: Record<string, string> = { ...LIBRARY_HEADERS, ...own };
  const send: Fetch = (input, init) => {
    const sent = new Headers(init?.headers);
    for (const [name, values] of added) {
      const current = sent.get(name);
      if (current == null || !values.has(current)) {
        continue;
      }
      const configured = wrapped.configured.get(name);
      const value = name === 'api-key' ? (own[name] ?? configured) : (configured ?? replaced[name]);
      if (value != null) {
        sent.set(name, toHeaderText(value));
      } else {
        sent.delete(name);
      }
    }
    return (fetch ?? globalThis.fetch)(input, { ...init, headers: sent });
  };
  wrappers.set(send, wrapped);
  return send;
}

/**
 * The OpenAI client options with only the organization, project and headers they already hold;
 * `credential` is the header that signs the client in and `variable` what `OPENAI_CUSTOM_HEADERS`
 * holds.
 */
export function withoutOpenAIVariables(
  configuration: NonNullable<OpenAIConfiguration>,
  credential: Record<string, string>,
  variable: string | undefined,
): NonNullable<OpenAIConfiguration> {
  const { project, organization, defaultHeaders } = configuration;
  const fetch = withoutVariableHeaders(
    variable,
    configuration.fetch as Fetch | undefined,
    defaultHeaders,
    {
      ...credential,
      ...(organization && { 'openai-organization': organization }),
      ...(project && { 'openai-project': project }),
    },
  );
  return {
    ...configuration,
    ...(fetch && { fetch }),
    /** Unset, the client would read the variables itself. */
    organization: organization ?? null,
    project: project ?? null,
  };
}

/** The Anthropic counterpart, with what `ANTHROPIC_CUSTOM_HEADERS` holds. */
export function withoutAnthropicVariables(
  options: AnthropicOptions | undefined,
  credential: Record<string, string>,
  variable: string | undefined,
): AnthropicOptions {
  const fetch = withoutVariableHeaders(
    variable,
    options?.fetch as Fetch | undefined,
    options?.defaultHeaders,
    { 'anthropic-version': '2023-06-01', ...credential },
  );
  return { ...options, ...(fetch && { fetch }), authToken: options?.authToken ?? null };
}

/** Whether a client's options were set up without the variables. */
export function leavesVariablesOut(options: Record<string, unknown> | undefined): boolean {
  const configuration = options?.configuration as { project?: unknown } | undefined;
  const clientOptions = options?.clientOptions as { authToken?: unknown } | undefined;
  return configuration?.project === null || clientOptions?.authToken === null;
}
