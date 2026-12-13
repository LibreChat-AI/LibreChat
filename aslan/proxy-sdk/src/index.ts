import { EnvHttpProxyAgent } from 'undici';

export const RESOURCE_PROVIDERS = ['byteful', 'oxylabs', 'decodo'] as const;

export type ResourceProvider = (typeof RESOURCE_PROVIDERS)[number];
export type Selection = Readonly<Record<string, unknown>>;

export interface AcquisitionPlan {
  readonly personaId: string;
  readonly resourceProvider: ResourceProvider;
  readonly selection: Selection;
  readonly idempotencyKey: string;
}

export interface ProvisioningConfig {
  readonly baseURL: string;
  readonly token: string;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
}

export type ProvisioningRequestInit = RequestInit & {
  readonly dispatcher?: EnvHttpProxyAgent | undefined;
};

export type FetchImpl = (input: string, init?: ProvisioningRequestInit) => Promise<Response>;

export interface SafeError {
  readonly code: string;
  readonly message: string;
}

export type ResponseEnvelope<T = unknown> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly error: SafeError;
    };

export type ProvidersResponse = ResponseEnvelope;
export type DiscoveryResponse = ResponseEnvelope;
export type OptionsResponse = ResponseEnvelope;
export type ResourcesResponse = ResponseEnvelope;
export type OperationResponse = ResponseEnvelope;
export type EventsResponse = ResponseEnvelope;

export class ProvisioningError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
  }

  toJSON(): SafeError {
    return { code: this.code, message: this.message };
  }
}

function failure(code: string, message: string): ResponseEnvelope<never> {
  return { ok: false, error: { code, message } };
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProvisioningError('invalid_argument', `${label} is required.`);
  }
  return value;
}

function requiredSelection(value: unknown): Selection {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProvisioningError('invalid_argument', 'selection must be a JSON object.');
  }
  return value as Selection;
}

function requiredProvider(value: unknown): ResourceProvider {
  if (typeof value !== 'string' || !RESOURCE_PROVIDERS.includes(value as ResourceProvider)) {
    throw new ProvisioningError(
      'invalid_argument',
      'resourceProvider must be byteful, oxylabs, or decodo.',
    );
  }
  return value as ResourceProvider;
}

/** Creates an exact plan without network I/O or idempotency-key generation. */
export function createAcquisitionPlan(input: AcquisitionPlan): AcquisitionPlan {
  const personaId = requiredString(input?.personaId, 'personaId');
  const resourceProvider = requiredProvider(input?.resourceProvider);
  const selection = requiredSelection(input?.selection);
  const idempotencyKey = requiredString(input?.idempotencyKey, 'idempotencyKey');

  return { personaId, resourceProvider, selection, idempotencyKey };
}

function normalizeBaseURL(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProvisioningError('invalid_config', 'baseURL is required.');
  }

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ProvisioningError('invalid_config', 'baseURL must be an absolute HTTP(S) URL.');
  }

  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new ProvisioningError(
      'invalid_config',
      'baseURL must be an HTTP(S) URL without credentials, query, or fragment.',
    );
  }

  return url.toString().replace(/\/+$/, '');
}

function httpFailure(status: number): ResponseEnvelope<never> {
  if (status === 401 || status === 403) {
    return failure('unauthorized', 'The provisioning service rejected the reader credential.');
  }
  if (status === 404) {
    return failure('not_found', 'The requested provisioning information was not found.');
  }
  if (status === 429) {
    return failure('rate_limited', 'The provisioning service rate limit was reached.');
  }
  if (status >= 500) {
    return failure('upstream_unavailable', 'The provisioning service is unavailable.');
  }
  return failure('upstream_error', 'The provisioning request could not be completed.');
}

interface RequestOptions {
  readonly method: 'GET' | 'POST';
  readonly body?: unknown;
}

export class ProvisioningClient {
  private readonly baseURL: string;
  private readonly token: string;
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;
  private readonly dispatcher: EnvHttpProxyAgent | undefined;

  constructor(config: ProvisioningConfig) {
    if (config == null || typeof config !== 'object') {
      throw new ProvisioningError('invalid_config', 'Explicit client configuration is required.');
    }

    this.baseURL = normalizeBaseURL(config.baseURL);
    this.token = requiredToken(config.token);
    this.timeoutMs = config.timeoutMs ?? 30_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new ProvisioningError('invalid_config', 'timeoutMs must be a positive integer.');
    }

    const fetchImpl = config.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new ProvisioningError(
        'invalid_config',
        'fetchImpl must be a fetch-compatible function.',
      );
    }
    this.fetchImpl = fetchImpl;
    // Attached SRT requires its filtered proxy even for loopback; ambient NO_PROXY must not bypass it.
    this.dispatcher = [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ].some((key) => process.env[key])
      ? new EnvHttpProxyAgent({ noProxy: '' })
      : undefined;
  }

  providers(): Promise<ProvidersResponse> {
    return this.request('/tools/providers', { method: 'GET' });
  }

  discover(
    field: string,
    selection: Selection,
    provider: ResourceProvider,
  ): Promise<DiscoveryResponse> {
    const validField = requiredString(field, 'field');
    const validSelection = requiredSelection(selection);
    const validProvider = requiredProvider(provider);
    return this.request('/tools/discovery', {
      method: 'POST',
      body: { provider: validProvider, field: validField, selection: validSelection },
    });
  }

  options(selection: Selection, provider: ResourceProvider): Promise<OptionsResponse> {
    const validSelection = requiredSelection(selection);
    const validProvider = requiredProvider(provider);
    return this.request('/tools/options', {
      method: 'POST',
      body: { provider: validProvider, selection: validSelection },
    });
  }

  resources(personaId: string): Promise<ResourcesResponse> {
    const persona = requiredString(personaId, 'personaId');
    const query = new URLSearchParams({ persona_id: persona });
    return this.request(`/tools/resources?${query}`, { method: 'GET' });
  }

  operation(personaId: string, operationId: string): Promise<OperationResponse> {
    const persona = requiredString(personaId, 'personaId');
    const operation = requiredString(operationId, 'operationId');
    const query = new URLSearchParams({ persona_id: persona });
    return this.request(`/tools/operations/${encodeURIComponent(operation)}?${query}`, {
      method: 'GET',
    });
  }

  events(personaId: string, resourceId: string): Promise<EventsResponse> {
    const persona = requiredString(personaId, 'personaId');
    const resource = requiredString(resourceId, 'resourceId');
    const query = new URLSearchParams({ persona_id: persona });
    return this.request(`/tools/events/${encodeURIComponent(resource)}?${query}`, {
      method: 'GET',
    });
  }

  plan(input: AcquisitionPlan): AcquisitionPlan {
    return createAcquisitionPlan(input);
  }

  private async request(path: string, options: RequestOptions): Promise<ResponseEnvelope> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      try {
        body = JSON.stringify(options.body);
      } catch {
        return failure('invalid_argument', 'selection must be JSON serializable.');
      }
      if (body === undefined) {
        return failure('invalid_argument', 'selection must be JSON serializable.');
      }
      headers['Content-Type'] = 'application/json';
    }

    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseURL}${path}`, {
        method: options.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      });
    } catch {
      if (signal.aborted) {
        return failure('request_timeout', 'The provisioning request timed out.');
      }
      return failure('provisioning_unavailable', 'The provisioning service could not be reached.');
    }

    if (!response.ok) {
      return httpFailure(response.status);
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      return failure(
        'invalid_upstream_response',
        'The provisioning service returned an invalid response.',
      );
    }

    if (text.trim() === '') {
      return { ok: true, status: response.status, data: null };
    }

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return failure(
        'invalid_upstream_response',
        'The provisioning service returned an invalid response.',
      );
    }
    return { ok: true, status: response.status, data };
  }
}

function requiredToken(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProvisioningError('invalid_config', 'token is required.');
  }
  return value;
}
