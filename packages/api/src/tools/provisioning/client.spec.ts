import type { ResourceProvider } from './client';
import { createProvisioningClient, RESOURCE_PROVIDERS } from './client';

const config = {
  enabled: true,
  baseURL: 'http://127.0.0.1:9200/',
  timeoutMs: 1000,
  allowAcquisition: true,
};

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function calls(fetchImpl: jest.Mock) {
  return fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
}

describe('provisioning client', () => {
  it('requires explicit enablement, a base URL, and an agent token', () => {
    expect(createProvisioningClient({ config: undefined, token: 'secret' })).toBeNull();
    expect(createProvisioningClient({ config, token: undefined })).toBeNull();
    expect(
      createProvisioningClient({ config: { ...config, enabled: false }, token: 'secret' }),
    ).toBeNull();
  });

  it('lists providers with the agent credential and no caller-supplied scope headers', async () => {
    const fetchImpl = jest.fn(async () => json({ providers: [] }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    await expect(client.providers()).resolves.toEqual({
      ok: true,
      value: { providers: [] },
    });
    const [url, init] = calls(fetchImpl)[0];
    expect(url).toBe('http://127.0.0.1:9200/tools/providers');
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer secret' });
    expect(JSON.stringify(init.headers)).not.toContain('x-provisioning');
  });

  it('uses field-omitted progressive discovery and preserves its self-describing plan', async () => {
    const plan = {
      resourceProvider: 'agentcard',
      selection: { card_type: 'multi_use' },
      next: [
        {
          field: 'amount_dollars',
          options: [{ value: 20, label: '$20' }],
          required: [],
          used: ['card_type'],
        },
      ],
      requirements: [{ field: 'first_name', kind: 'string', required: true, sensitive: true }],
      empty_reason: null,
      relaxations: [],
      page: { limit: 25, cursor: null, has_more: false },
    };
    const fetchImpl = jest.fn(async () => json(plan));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { card_type: 'multi_use' };
    await expect(client.discover({ selection, resourceProvider: 'agentcard' })).resolves.toEqual({
      ok: true,
      value: plan,
    });
    const [url, init] = calls(fetchImpl)[0];
    expect(url).toBe('http://127.0.0.1:9200/tools/discovery');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'agentcard', selection });
    expect(plan).not.toHaveProperty('complete');
    expect(plan).not.toHaveProperty('candidate');
  });

  it('injects canonical persona scope for card discovery in both transport modes', async () => {
    for (const direct of [false, true]) {
      const fetchImpl = jest.fn(async () => json({ next: [] }));
      const client = createProvisioningClient({
        config: direct ? { ...config, mode: 'direct' as const, organization: 'sandbox' } : config,
        token: 'secret',
        fetchImpl,
      })!;
      await client.discover({
        selection: { provider: 'byoc' },
        resourceProvider: 'byoc',
        personaId: 'persona-1',
      });
      const [url, init] = calls(fetchImpl)[0];
      expect(url).toBe(
        direct
          ? 'http://127.0.0.1:9200/v1/providers/byoc/discovery'
          : 'http://127.0.0.1:9200/tools/discovery',
      );
      expect(JSON.parse(String(init.body))).toEqual({
        ...(direct ? {} : { provider: 'byoc' }),
        selection: { provider: 'byoc', personaId: 'persona-1' },
      });
      expect(JSON.parse(String(init.body))).not.toHaveProperty('personaId');
      if (direct) {
        expect(init.headers).toMatchObject({ 'X-Provisioning-Persona': 'persona-1' });
      } else {
        expect(JSON.stringify(init.headers)).not.toContain('X-Provisioning-Persona');
      }
    }
  });

  it('passes bounded candidate pagination and returns exact candidates unchanged', async () => {
    const candidates = [
      {
        selection: { provider: 'byteful', kind: 'isp', country: 'US' },
        product: { network: 'isp' },
        availability: { state: 'available', checked_at: 123 },
      },
    ];
    const page = { limit: 10, cursor: '10', has_more: true };
    const fetchImpl = jest.fn(async () => json({ candidates, page }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { country: 'US' };
    await expect(
      client.discover({
        selection,
        resourceProvider: 'byteful',
        view: 'candidates',
        limit: 10,
        cursor: '0',
      }),
    ).resolves.toEqual({ ok: true, value: { candidates, page } });
    const [, init] = calls(fetchImpl)[0];
    expect(JSON.parse(String(init.body))).toEqual({
      provider: 'byteful',
      selection,
      view: 'candidates',
      limit: 10,
      cursor: '0',
    });
  });

  it('keeps legacy field-specific discovery calls available', async () => {
    const fetchImpl = jest.fn(async () => json({ options: [] }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { kind: 'isp', country: 'us' };
    await client.discover({ field: 'cities', selection, resourceProvider: 'byteful' });
    const [url, init] = calls(fetchImpl)[0];
    expect(url).toBe('http://127.0.0.1:9200/tools/discovery');
    expect(JSON.parse(String(init.body))).toEqual({
      provider: 'byteful',
      field: 'cities',
      selection,
    });
  });

  it('preserves exact relaxation candidates without forwarding upstream error details', async () => {
    const relaxations = [
      {
        changes: [{ operation: 'replace', field: 'country', value: 'CA' }],
        candidate: {
          selection: { provider: 'byteful', kind: 'isp', country: 'CA' },
          product: { network: 'isp' },
          availability: { state: 'available', checked_at: 123 },
        },
      },
    ];
    const fetchImpl = jest.fn(async () =>
      json({ code: 'no_matching_resources', message: 'private upstream detail', relaxations }, 409),
    );
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const result = await client.discover({
      selection: { country: 'ZZ' },
      resourceProvider: 'byteful',
    });
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'no_matching_resources',
        message:
          'No resource matches all current constraints. Review the supplied relaxations explicitly before changing the selection.',
        relaxations,
      },
    });
    expect(JSON.stringify(result)).not.toContain('private upstream detail');
  });

  it('preserves only allowlisted action_required details', async () => {
    const details = {
      reason: 'needs_onboarding',
      gate: 'org_onboarding_required',
      cardholder_id: 'ch_individual',
      session_id: 'cos_demo',
      onboarding_url: 'https://issuer.example/onboard/capability',
      retry_after_seconds: 30,
      amount_cents: 2000,
      currency: 'USD',
      card_number: '4242424242424242',
      private: 'private upstream detail',
    };
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        json({ code: 'action_required', message: 'private upstream detail', details }, 409),
      )
      .mockResolvedValueOnce(
        json(
          {
            code: 'action_required',
            details: { reason: 'blocked', onboarding_url: 'https://user:secret@issuer.example/' },
          },
          409,
        ),
      );
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const input = { provider: 'agentcard', amount_dollars: 20 };
    const first = await client.acquire('persona-1', input, 'intent-1', 'agentcard');
    expect(first).toEqual({
      ok: false,
      error: {
        code: 'action_required',
        message:
          'Acquisition requires an external action. Review the supplied action details, then start a new acquisition after completing it.',
        details: {
          reason: 'needs_onboarding',
          gate: 'org_onboarding_required',
          cardholder_id: 'ch_individual',
          session_id: 'cos_demo',
          onboarding_url: 'https://issuer.example/onboard/capability',
          retry_after_seconds: 30,
          amount_cents: 2000,
          currency: 'USD',
        },
      },
    });
    const second = await client.acquire('persona-1', input, 'intent-2', 'agentcard');
    expect(second).toMatchObject({ error: { details: { reason: 'blocked' } } });
    expect(JSON.stringify(second)).not.toContain('user:secret');
    for (const result of [first, second]) {
      expect(JSON.stringify(result)).not.toContain('private upstream detail');
      expect(JSON.stringify(result)).not.toContain('4242424242424242');
    }
  });

  it('uses synchronous acquisition, legacy verification, and inventory routes', async () => {
    const resource = { id: 'resource-1', persona_id: 'persona-1', status: 'ready' };
    const fetchImpl = jest.fn(async () => json(resource));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { provider: 'byteful', kind: 'isp', country: 'us' };
    await expect(client.acquire('persona-1', selection, 'intent-1', 'byteful')).resolves.toEqual({
      ok: true,
      value: resource,
    });
    await client.verify('persona-1', 'resource-1', 'verify-1');
    await client.resources('persona-1');
    const requests = calls(fetchImpl);
    expect(requests.map(([url]) => url)).toEqual([
      'http://127.0.0.1:9200/tools/acquire',
      'http://127.0.0.1:9200/tools/lifecycle',
      'http://127.0.0.1:9200/tools/resources?persona_id=persona-1',
    ]);
    expect(JSON.parse(String(requests[0][1].body))).toEqual({
      persona_id: 'persona-1',
      provider: 'byteful',
      selection,
      idempotency_key: 'intent-1',
    });
    expect(JSON.parse(String(requests[1][1].body))).toEqual({
      persona_id: 'persona-1',
      resource_id: 'resource-1',
      action: 'verify',
      args: {},
      idempotency_key: 'verify-1',
    });
  });

  it('dispatches individual inspection only to safe provider-specific reads', async () => {
    const fetchImpl = jest.fn(async () => json({ id: 'operation-1', status: 'succeeded' }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const actions: Partial<Record<ResourceProvider, string>> = {
      pikasim: 'status',
      sms1001: 'status',
      agentcard: 'balance',
      decodo: 'inspect',
      byteful: 'verify',
      oxylabs: 'verify',
      'manual.email': 'status',
    };
    for (const provider of RESOURCE_PROVIDERS.filter((provider) => provider !== 'byoc')) {
      await client.inspect('persona-1', 'resource-1', provider, `inspect-${provider}`);
    }
    expect(calls(fetchImpl).map(([, init]) => JSON.parse(String(init.body)).action)).toEqual(
      RESOURCE_PROVIDERS.filter((provider) => provider !== 'byoc').map(
        (provider) => actions[provider],
      ),
    );
    for (const [url] of calls(fetchImpl)) {
      expect(url).toBe('http://127.0.0.1:9200/tools/lifecycle');
    }

    const before = fetchImpl.mock.calls.length;
    await expect(
      client.inspect('persona-1', 'resource-1', 'byoc', 'inspect-byoc'),
    ).resolves.toMatchObject({ error: { code: 'unsupported_inspection' } });
    expect(fetchImpl).toHaveBeenCalledTimes(before);
  });

  it('uses the existing cleanup route with exact attribution arguments', async () => {
    const fetchImpl = jest.fn(async () => json({ id: 'operation-1', status: 'processing' }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const args = { provider: 'oxylabs', kind: 'proxy', orderId: 'external-1' };
    await client.cleanup('persona-1', 'resource-1', 'cleanup-1', args);
    const [url, init] = calls(fetchImpl)[0];
    expect(url).toBe('http://127.0.0.1:9200/tools/cleanup');
    expect(JSON.parse(String(init.body))).toEqual({
      persona_id: 'persona-1',
      resource_id: 'resource-1',
      args,
      idempotency_key: 'cleanup-1',
    });
  });

  it('returns stable sanitized failures without forwarding upstream details or credentials', async () => {
    const fetchImpl = jest.fn(async () =>
      json({ code: 'target_unavailable', message: 'secret supplier details' }, 409),
    );
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const result = await client.acquire(
      'persona-1',
      { provider: 'byteful', kind: 'isp' },
      'intent-1',
      'byteful',
    );
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: { code: 'target_unavailable' } });
    expect(JSON.stringify(result)).not.toContain('secret supplier details');
    expect(JSON.stringify(result)).not.toContain('Bearer secret');
  });

  it('returns a safe conflict when a key is replayed with a changed payload', async () => {
    const fetchImpl = jest.fn(async () =>
      json({ code: 'operation_fingerprint_conflict', message: 'private payload details' }, 409),
    );
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    await expect(
      client.acquire('persona-1', { provider: 'byteful', kind: 'isp' }, 'intent-1', 'byteful'),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: 'operation_fingerprint_conflict',
        message:
          'The idempotency key was already used for a different acquisition payload. Replay the identical payload or use a new key for a new acquisition.',
      },
    });
  });

  it('uses scoped direct discovery and blocks acquisition and cleanup when read-only', async () => {
    const fetchImpl = jest.fn(async () => json({ providers: [] }));
    const client = createProvisioningClient({
      config: {
        ...config,
        mode: 'direct',
        organization: 'sandbox',
        allowAcquisition: false,
      },
      token: 'secret',
      fetchImpl,
    })!;
    await client.providers();
    let [url, init] = calls(fetchImpl)[0];
    expect(url).toBe('http://127.0.0.1:9200/v1/providers');
    expect(init.headers).toMatchObject({ 'X-Provisioning-Org': 'sandbox' });
    expect(JSON.stringify(init.headers)).not.toContain('X-Provisioning-Persona');

    await client.discover({
      selection: { country: 'US' },
      resourceProvider: 'decodo',
      view: 'candidates',
      limit: 5,
    });
    [url, init] = calls(fetchImpl)[1];
    expect(url).toBe('http://127.0.0.1:9200/v1/providers/decodo/discovery');
    expect(JSON.parse(String(init.body))).toEqual({
      selection: { country: 'US' },
      view: 'candidates',
      limit: 5,
    });

    const before = fetchImpl.mock.calls.length;
    for (const provider of RESOURCE_PROVIDERS) {
      await expect(
        client.acquire('persona-1', {}, `intent-${provider}`, provider),
      ).resolves.toMatchObject({ error: { code: 'acquisition_disabled' } });
    }
    await expect(client.cleanup('persona-1', 'resource-1', 'cleanup-1')).resolves.toMatchObject({
      error: { code: 'cleanup_disabled' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(before);
  });

  it('uses authorized persona scope and encoded IDs for direct acquisition and resource operations', async () => {
    const fetchImpl = jest.fn(async () => json({ status: 'ready' }));
    const client = createProvisioningClient({
      config: { ...config, mode: 'direct', organization: 'sandbox' },
      token: 'secret',
      fetchImpl,
    })!;
    await client.acquire('persona-1', { provider: 'byteful' }, 'intent-1', 'byteful');
    await client.resources('persona-1');
    await client.inspect('persona-1', 'resource/1', 'decodo', 'inspect-1');
    await client.cleanup('persona-1', 'resource/1', 'cleanup-1');
    const requests = calls(fetchImpl);
    expect(requests.map(([url]) => url)).toEqual([
      'http://127.0.0.1:9200/v1/acquisitions',
      'http://127.0.0.1:9200/v1/resources?persona_id=persona-1',
      'http://127.0.0.1:9200/v1/resources/resource%2F1/lifecycle',
      'http://127.0.0.1:9200/v1/resources/resource%2F1/cleanup',
    ]);
    expect(JSON.parse(String(requests[0][1].body))).toMatchObject({ persona_id: 'persona-1' });
    expect(JSON.parse(String(requests[2][1].body))).toEqual({
      persona_id: 'persona-1',
      action: 'inspect',
      args: {},
      idempotency_key: 'inspect-1',
    });
    expect(JSON.parse(String(requests[3][1].body))).toEqual({
      persona_id: 'persona-1',
      action: 'cleanup',
      args: {},
      idempotency_key: 'cleanup-1',
    });
    for (const [, init] of requests) {
      expect(init.headers).toMatchObject({
        'X-Provisioning-Org': 'sandbox',
        'X-Provisioning-Persona': 'persona-1',
      });
    }
  });

  it('requires organization but no static persona in direct mode', () => {
    expect(
      createProvisioningClient({ config: { ...config, mode: 'direct' }, token: 'secret' }),
    ).toBeNull();
  });

  it('does not expose preflight, arbitrary lifecycle, or operation recovery methods', () => {
    const client = createProvisioningClient({ config, token: 'secret' })!;
    const surface = client as unknown as Record<string, unknown>;
    for (const method of ['options', 'operation', 'reconcile', 'lifecycle']) {
      expect(surface[method]).toBeUndefined();
    }
  });

  it('maps network failures and invalid upstream payloads to safe codes', async () => {
    const offline = createProvisioningClient({
      config,
      token: 'secret',
      fetchImpl: jest.fn(async () => {
        throw new Error('private network detail');
      }),
    })!;
    await expect(offline.providers()).resolves.toMatchObject({
      error: { code: 'provisioning_unavailable' },
    });

    const invalid = createProvisioningClient({
      config,
      token: 'secret',
      fetchImpl: jest.fn(async () => new Response('not-json')),
    })!;
    await expect(invalid.providers()).resolves.toMatchObject({
      error: { code: 'invalid_upstream_response' },
    });
  });
});
