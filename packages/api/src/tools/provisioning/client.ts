import type { TCustomConfig } from 'librechat-data-provider';

export type ProvisioningConfig = TCustomConfig['provisioning'];

export const RESOURCE_PROVIDERS = [
  'pikasim',
  'sms1001',
  'agentcard',
  'byoc',
  'byteful',
  'oxylabs',
  'decodo',
  'manual.email',
] as const;

export type ResourceProvider = (typeof RESOURCE_PROVIDERS)[number];
export type DiscoveryView = 'progressive' | 'candidates';

export interface DiscoveryRequest {
  selection: Record<string, unknown>;
  resourceProvider: ResourceProvider;
  personaId?: string;
  field?: string;
  view?: DiscoveryView;
  limit?: number;
  cursor?: string;
}

export type ProvisioningResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        relaxations?: unknown[];
        details?: Record<string, string | number>;
      };
    };

export type ProvisioningFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProvisioningClient {
  providers(): Promise<ProvisioningResult>;
  discover(input: DiscoveryRequest): Promise<ProvisioningResult>;
  acquire(
    personaId: string,
    selection: unknown,
    idempotencyKey: string,
    resourceProvider: ResourceProvider,
  ): Promise<ProvisioningResult>;
  inspect(
    personaId: string,
    resourceId: string,
    resourceProvider: ResourceProvider,
    idempotencyKey: string,
  ): Promise<ProvisioningResult>;
  cleanup(
    personaId: string,
    resourceId: string,
    idempotencyKey: string,
    args?: unknown,
  ): Promise<ProvisioningResult>;
  verify(
    personaId: string,
    resourceId: string,
    idempotencyKey: string,
  ): Promise<ProvisioningResult>;
  resources(personaId: string): Promise<ProvisioningResult>;
}

type InspectionAction = 'status' | 'balance' | 'inspect' | 'verify';

const inspectionActions: Partial<Record<ResourceProvider, InspectionAction>> = {
  pikasim: 'status',
  sms1001: 'status',
  agentcard: 'balance',
  byteful: 'verify',
  oxylabs: 'verify',
  decodo: 'inspect',
  'manual.email': 'status',
};

const messages: Record<string, string> = {
  target_unavailable:
    'No inventory currently matches this selection. Revise the target or supplier before starting a new acquisition.',
  no_matching_resources:
    'No resource matches all current constraints. Review the supplied relaxations explicitly before changing the selection.',
  operation_fingerprint_conflict:
    'The idempotency key was already used for a different acquisition payload. Replay the identical payload or use a new key for a new acquisition.',
  unauthorized: 'The provisioning sandbox rejected the configured agent credential.',
  upstream_unavailable: 'The provisioning service is unavailable.',
  acquisition_disabled: 'Acquisition is disabled for this provisioning connection.',
  cleanup_disabled: 'Cleanup is disabled for this read-only provisioning connection.',
  unsupported_inspection:
    'This provider supports inventory reads but not individual resource inspection.',
  action_required:
    'Acquisition requires an external action. Review the supplied action details, then start a new acquisition after completing it.',
};

const actionDetailFields = [
  'reason',
  'gate',
  'cardholder_id',
  'session_id',
  'onboarding_url',
  'retryAfterSeconds',
  'retry_after_seconds',
  'deposit_address',
  'funding_address',
  'amount_cents',
  'currency',
] as const;

function actionDetails(payload: unknown): Record<string, string | number> | undefined {
  if (payload == null || typeof payload !== 'object') {
    return undefined;
  }
  const source = (payload as { details?: unknown }).details;
  if (source == null || typeof source !== 'object' || Array.isArray(source)) {
    return undefined;
  }
  const details: Record<string, string | number> = {};
  for (const field of actionDetailFields) {
    const value = (source as Record<string, unknown>)[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      details[field] = value;
      continue;
    }
    if (typeof value !== 'string' || value.length > 4096 || /[\p{Cc}]/u.test(value)) {
      continue;
    }
    if (field === 'onboarding_url') {
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password) {
          continue;
        }
      } catch {
        continue;
      }
    }
    details[field] = value;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function failure(code: string, payload?: unknown): ProvisioningResult {
  const normalized = /^[a-z_]{1,100}$/.test(code) ? code : 'upstream_error';
  const relaxations =
    normalized === 'no_matching_resources' &&
    payload != null &&
    typeof payload === 'object' &&
    Array.isArray((payload as { relaxations?: unknown }).relaxations)
      ? (payload as { relaxations: unknown[] }).relaxations
      : undefined;
  const details = normalized === 'action_required' ? actionDetails(payload) : undefined;
  return {
    ok: false,
    error: {
      code: normalized,
      message: messages[normalized] ?? 'The provisioning request could not be completed.',
      ...(relaxations ? { relaxations } : {}),
      ...(details ? { details } : {}),
    },
  };
}

/** A small transport for the sandbox /tools facade or a scoped direct /v1 service. */
export function createProvisioningClient({
  config,
  token,
  fetchImpl = fetch,
}: {
  config: ProvisioningConfig;
  token?: string;
  fetchImpl?: ProvisioningFetch;
}): ProvisioningClient | null {
  if (config == null || config.enabled !== true || !config.baseURL || !token) {
    return null;
  }
  if (config.mode === 'direct' && !config.organization) {
    return null;
  }
  const base = config.baseURL.replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 140_000;
  const direct = config.mode === 'direct';
  const organization = config.organization ?? '';

  async function request(path: string, init: { method: string; body?: unknown; persona?: string }) {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(direct ? { 'X-Provisioning-Org': organization } : {}),
          ...(direct && init.persona ? { 'X-Provisioning-Persona': init.persona } : {}),
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return failure('provisioning_unavailable');
    }

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return failure(typeof payload?.code === 'string' ? payload.code : 'upstream_error', payload);
    }
    if (payload == null || typeof payload !== 'object') {
      return failure('invalid_upstream_response');
    }
    return { ok: true as const, value: payload as unknown };
  }

  function lifecycle(
    personaId: string,
    resourceId: string,
    action: InspectionAction,
    idempotencyKey: string,
  ) {
    return request(
      direct ? `/v1/resources/${encodeURIComponent(resourceId)}/lifecycle` : '/tools/lifecycle',
      {
        method: 'POST',
        persona: personaId,
        body: direct
          ? { persona_id: personaId, action, args: {}, idempotency_key: idempotencyKey }
          : {
              persona_id: personaId,
              resource_id: resourceId,
              action,
              args: {},
              idempotency_key: idempotencyKey,
            },
      },
    );
  }

  return {
    providers: () => request(direct ? '/v1/providers' : '/tools/providers', { method: 'GET' }),
    discover: ({ resourceProvider, personaId, selection, ...input }: DiscoveryRequest) => {
      const scoped = personaId === undefined ? selection : { ...selection, personaId };
      return request(direct ? `/v1/providers/${resourceProvider}/discovery` : '/tools/discovery', {
        method: 'POST',
        persona: personaId,
        body: direct
          ? { ...input, selection: scoped }
          : { provider: resourceProvider, ...input, selection: scoped },
      });
    },
    acquire: (
      personaId: string,
      selection: unknown,
      idempotencyKey: string,
      resourceProvider: ResourceProvider,
    ) => {
      if (config.allowAcquisition !== true) {
        return Promise.resolve(failure('acquisition_disabled'));
      }
      return request(direct ? '/v1/acquisitions' : '/tools/acquire', {
        method: 'POST',
        persona: personaId,
        body: {
          persona_id: personaId,
          provider: resourceProvider,
          selection,
          idempotency_key: idempotencyKey,
        },
      });
    },
    inspect: (
      personaId: string,
      resourceId: string,
      resourceProvider: ResourceProvider,
      idempotencyKey: string,
    ) => {
      const action = inspectionActions[resourceProvider];
      return action
        ? lifecycle(personaId, resourceId, action, idempotencyKey)
        : Promise.resolve(failure('unsupported_inspection'));
    },
    cleanup: (personaId: string, resourceId: string, idempotencyKey: string, args = {}) => {
      if (config.allowAcquisition !== true) {
        return Promise.resolve(failure('cleanup_disabled'));
      }
      return request(
        direct ? `/v1/resources/${encodeURIComponent(resourceId)}/cleanup` : '/tools/cleanup',
        {
          method: 'POST',
          persona: personaId,
          body: direct
            ? {
                persona_id: personaId,
                action: 'cleanup',
                args,
                idempotency_key: idempotencyKey,
              }
            : {
                persona_id: personaId,
                resource_id: resourceId,
                args,
                idempotency_key: idempotencyKey,
              },
        },
      );
    },
    verify: (personaId: string, resourceId: string, idempotencyKey: string) =>
      lifecycle(personaId, resourceId, 'verify', idempotencyKey),
    resources: (personaId: string) =>
      request(
        `${direct ? '/v1/resources' : '/tools/resources'}?persona_id=${encodeURIComponent(personaId)}`,
        {
          method: 'GET',
          persona: personaId,
        },
      ),
  };
}
