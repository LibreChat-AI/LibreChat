import { extractEnvVariable } from 'librechat-data-provider';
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

/** The headers a variable holds, one `Name: value` a line, as the libraries read them. */
function parseHeaders(value: string | undefined): Array<[name: string, value: string]> {
  const headers = new Headers();
  for (const line of value?.trim().split('\n') ?? []) {
    const colon = line.indexOf(':');
    try {
      headers.set(line.slice(0, Math.max(colon, 0)).trim(), line.slice(colon + 1).trim());
    } catch {
      /** Not a header: the library sends no request with it either. */
    }
  }
  return [...headers];
}

/** The values an endpoint's headers are configured with, by lowercase name. */
function getConfigured(headers: object | null | undefined): Map<string, string | undefined> {
  return new Map(
    Object.entries(headers ?? {}).map(([name, value]) => [
      name.toLowerCase(),
      typeof value === 'string' ? toHeaderText(extractEnvVariable(value)).trim() : undefined,
    ]),
  );
}

/** What each `fetch` made here compares with, until the placeholders of a request are filled in. */
const configuredHeaders = new WeakMap<object, { values: ReturnType<typeof getConfigured> }>();

/** Tells the `fetch` of a client the headers its placeholders were resolved to. */
export function setResolvedHeaders(fetch: unknown, headers: object): void {
  const configured = typeof fetch === 'function' ? configuredHeaders.get(fetch) : undefined;
  if (configured) {
    configured.values = getConfigured(headers);
  }
}

/**
 * `fetch` without the headers the library took from `variable`. The library puts them over its own,
 * so `own` holds what goes out in their place. A header stays when `headers` sets the same value.
 * The same name is not enough: a placeholder without a value for this user is left out later.
 */
function withoutVariableHeaders(
  variable: string,
  fetch: Fetch | undefined,
  headers: object | null | undefined,
  own: Record<string, string>,
): Fetch | undefined {
  const added = parseHeaders(process.env[variable]);
  if (added.length === 0) {
    return fetch;
  }
  const configured = { values: getConfigured(headers) };
  const replaced: Record<string, string> = { ...LIBRARY_HEADERS, ...own };
  const send: Fetch = (input, init) => {
    const sent = new Headers(init?.headers);
    for (const [name, value] of added) {
      if (sent.get(name) !== value || configured.values.get(name) === value) {
        continue;
      }
      if (replaced[name] != null) {
        sent.set(name, toHeaderText(replaced[name]));
      } else {
        sent.delete(name);
      }
    }
    return (fetch ?? globalThis.fetch)(input, { ...init, headers: sent });
  };
  configuredHeaders.set(send, configured);
  return send;
}

/**
 * The OpenAI client options with only the organization, project and headers they already hold;
 * `credential` is the header that signs the client in.
 */
export function withoutOpenAIVariables(
  configuration: NonNullable<OpenAIConfiguration>,
  credential: Record<string, string>,
): NonNullable<OpenAIConfiguration> {
  const { project, organization, defaultHeaders } = configuration;
  const fetch = withoutVariableHeaders(
    'OPENAI_CUSTOM_HEADERS',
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

/** The Anthropic counterpart. */
export function withoutAnthropicVariables(
  options: AnthropicOptions | undefined,
  credential: Record<string, string>,
): AnthropicOptions {
  const fetch = withoutVariableHeaders(
    'ANTHROPIC_CUSTOM_HEADERS',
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
