import { createProvisioningClient } from './client';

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

describe('provisioning sandbox client', () => {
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
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/tools/providers');
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer secret' });
    expect(JSON.stringify(init.headers)).not.toContain('x-provisioning');
  });

  it('passes discovery fields and selection context to the discovery facade', async () => {
    const fetchImpl = jest.fn(async () => json({ options: [] }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { kind: 'isp', country: 'us' };
    await client.discover('cities', selection, 'byteful');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/tools/discovery');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      provider: 'byteful',
      field: 'cities',
      selection,
    });
  });

  it('uses the synchronous acquisition, verification, and inventory routes', async () => {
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
    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:9200/tools/acquire',
      'http://127.0.0.1:9200/tools/lifecycle',
      'http://127.0.0.1:9200/tools/resources?persona_id=persona-1',
    ]);
    expect(JSON.parse(String(calls[0][1].body))).toEqual({
      persona_id: 'persona-1',
      provider: 'byteful',
      selection,
      idempotency_key: 'intent-1',
    });
    expect(JSON.parse(String(calls[1][1].body))).toEqual({
      persona_id: 'persona-1',
      resource_id: 'resource-1',
      action: 'verify',
      args: {},
      idempotency_key: 'verify-1',
    });
  });

  it('acquires Decodo through its provider instead of the Worker provider', async () => {
    const fetchImpl = jest.fn(async () => json({ id: 'resource-1', status: 'ready' }));
    const client = createProvisioningClient({ config, token: 'secret', fetchImpl })!;
    const selection = { country: 'US', city: 'New York', protocol: 'http', lifetime_seconds: 3600 };
    await client.acquire('persona-1', selection, 'intent-2', 'decodo');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/tools/acquire');
    expect(JSON.parse(String(init.body))).toEqual({
      persona_id: 'persona-1',
      provider: 'decodo',
      selection,
      idempotency_key: 'intent-2',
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

  it('uses scoped direct routes and blocks acquisition when disabled', async () => {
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
    let [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/v1/providers');
    expect(init.headers).toMatchObject({ 'X-Provisioning-Org': 'sandbox' });
    expect(JSON.stringify(init.headers)).not.toContain('X-Provisioning-Persona');

    await client.discover('cities', { country: 'US' }, 'decodo');
    [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/v1/providers/decodo/discovery');
    expect(JSON.parse(String(init.body))).toEqual({
      field: 'cities',
      selection: { country: 'US' },
    });

    await client.verify('persona-1', 'resource/1', 'verify-1');
    [url, init] = fetchImpl.mock.calls[2] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/v1/resources/resource%2F1/lifecycle');
    expect(JSON.parse(String(init.body))).toEqual({
      persona_id: 'persona-1',
      action: 'verify',
      args: {},
      idempotency_key: 'verify-1',
    });
    expect(init.headers).toMatchObject({ 'X-Provisioning-Persona': 'persona-1' });

    const before = fetchImpl.mock.calls.length;
    await expect(client.acquire('persona-1', {}, 'intent-1', 'byteful')).resolves.toMatchObject({
      error: { code: 'acquisition_disabled' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(before);
  });

  it('uses the authorized persona in direct acquisition and inventory requests', async () => {
    const fetchImpl = jest.fn(async () => json({ status: 'ready' }));
    const client = createProvisioningClient({
      config: { ...config, mode: 'direct', organization: 'sandbox' },
      token: 'secret',
      fetchImpl,
    })!;
    await client.acquire('persona-1', { provider: 'byteful' }, 'intent-1', 'byteful');
    await client.resources('persona-1');
    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:9200/v1/acquisitions',
      'http://127.0.0.1:9200/v1/resources?persona_id=persona-1',
    ]);
    expect(JSON.parse(String(calls[0][1].body))).toMatchObject({ persona_id: 'persona-1' });
    for (const [, init] of calls) {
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

  it('does not expose preflight or operation recovery methods', () => {
    const client = createProvisioningClient({ config, token: 'secret' })!;
    const surface = client as unknown as Record<string, unknown>;
    for (const method of ['options', 'operation', 'reconcile']) {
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
