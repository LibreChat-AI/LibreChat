import type { TCustomConfig } from 'librechat-data-provider';

export type ProvisioningConfig = TCustomConfig['provisioning'];
export type ResourceProvider = 'byteful' | 'oxylabs' | 'decodo';

export type ProvisioningResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string } };

export type ProvisioningFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProvisioningClient {
  providers(): Promise<ProvisioningResult>;
  discover(
    field: string,
    selection: unknown,
    resourceProvider: ResourceProvider,
  ): Promise<ProvisioningResult>;
  acquire(
    personaId: string,
    selection: unknown,
    idempotencyKey: string,
    resourceProvider: ResourceProvider,
  ): Promise<ProvisioningResult>;
  verify(
    personaId: string,
    resourceId: string,
    idempotencyKey: string,
  ): Promise<ProvisioningResult>;
  resources(personaId: string): Promise<ProvisioningResult>;
}

const messages: Record<string, string> = {
  target_unavailable:
    'No inventory currently matches this selection. Revise the target or supplier before starting a new acquisition.',
  operation_fingerprint_conflict:
    'The idempotency key was already used for a different acquisition payload. Replay the identical payload or use a new key for a new acquisition.',
  unauthorized: 'The provisioning sandbox rejected the configured agent credential.',
  upstream_unavailable: 'The provisioning service is unavailable.',
  acquisition_disabled: 'Acquisition is disabled for this provisioning connection.',
};

function failure(code: string): ProvisioningResult {
  const normalized = /^[a-z_]{1,100}$/.test(code) ? code : 'upstream_error';
  return {
    ok: false,
    error: {
      code: normalized,
      message: messages[normalized] ?? 'The provisioning request could not be completed.',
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
      return failure(typeof payload?.code === 'string' ? payload.code : 'upstream_error');
    }
    if (payload == null || typeof payload !== 'object') {
      return failure('invalid_upstream_response');
    }
    return { ok: true as const, value: payload as unknown };
  }

  return {
    providers: () => request(direct ? '/v1/providers' : '/tools/providers', { method: 'GET' }),
    discover: (field: string, selection: unknown, resourceProvider: ResourceProvider) =>
      request(direct ? `/v1/providers/${resourceProvider}/discovery` : '/tools/discovery', {
        method: 'POST',
        body: direct ? { field, selection } : { provider: resourceProvider, field, selection },
      }),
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
    verify: (personaId: string, resourceId: string, idempotencyKey: string) =>
      request(
        direct ? `/v1/resources/${encodeURIComponent(resourceId)}/lifecycle` : '/tools/lifecycle',
        {
          method: 'POST',
          persona: personaId,
          body: direct
            ? { persona_id: personaId, action: 'verify', args: {}, idempotency_key: idempotencyKey }
            : {
                persona_id: personaId,
                resource_id: resourceId,
                action: 'verify',
                args: {},
                idempotency_key: idempotencyKey,
              },
        },
      ),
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
