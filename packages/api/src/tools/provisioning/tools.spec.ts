import { ChatOpenAI } from '@langchain/openai';
import type { PlanStoreMethods } from '@librechat/data-schemas';
import type { ProvisioningClient } from './client';
import {
  createProvisioningTools,
  PROVISIONING_TOOL_NAMES,
  provisioningToolParameters,
  provisioningToolDescriptions,
} from './tools';
import { RESOURCE_PROVIDERS } from './client';

function makeClient(): ProvisioningClient {
  const result = { ok: true as const, value: { status: 'ready' } };
  return {
    providers: jest.fn(async () => result),
    discover: jest.fn(async () => result),
    acquire: jest.fn(async () => result),
    inspect: jest.fn(async () => result),
    cleanup: jest.fn(async () => result),
    verify: jest.fn(async () => result),
    resources: jest.fn(async () => result),
  };
}

function makeOwnership(): Parameters<typeof createProvisioningTools>[1] {
  return {
    scope: { tenantId: 'tenant', ownerId: 'user' },
    store: {
      getPersonaCard: jest.fn(async (_scope, personaId: string) =>
        personaId === 'persona-1'
          ? { ok: true as const, value: { personaId } }
          : { ok: false as const, error: { code: 'not_found' as const, path: 'personaId' } },
      ),
    } as unknown as PlanStoreMethods,
  };
}

function named(tools: ReturnType<typeof createProvisioningTools>, name: string) {
  const found = tools.find((tool) => tool.name === name);
  if (!found) {
    throw new Error(`Missing tool ${name}`);
  }
  return found;
}

function validAcquisitions() {
  return [
    {
      resourceProvider: 'pikasim',
      selection: {
        provider: 'pikasim',
        purpose: 'esim',
        code: 'plan-1',
        expectedPrice: 12,
      },
    },
    {
      resourceProvider: 'sms1001',
      selection: {
        provider: 'sms1001',
        purpose: 'otp',
        service: 'telegram',
        country: 'us',
        providerId: 'supplier-1',
        operator: 'operator-1',
        expectedPrice: 2,
      },
    },
    {
      resourceProvider: 'agentcard',
      selection: {
        provider: 'agentcard',
        amount_dollars: 20,
        card_type: 'multi_use',
        first_name: 'Test',
        last_name: 'Persona',
        date_of_birth: '1990-01-01',
        email: 'persona@example.test',
      },
    },
    {
      resourceProvider: 'byoc',
      selection: { provider: 'byoc', card_id: 'byoc_existing' },
    },
    {
      resourceProvider: 'byteful',
      selection: { provider: 'byteful', kind: 'isp', country: 'us' },
    },
    {
      resourceProvider: 'oxylabs',
      selection: {
        provider: 'oxylabs',
        kind: 'residential',
        country: '',
        target: { asn: 12345 },
      },
    },
    {
      resourceProvider: 'decodo',
      selection: {
        provider: 'decodo',
        kind: 'proxy',
        country: 'US',
        region: null,
        city: null,
        protocol: 'https',
        bandwidth_limit_gb: null,
        lifetime_seconds: 3600,
      },
    },
    {
      resourceProvider: 'manual.email',
      selection: {
        provider: 'manual.email',
        address: 'Owned@Example.Test',
        control_confirmed: true,
      },
    },
  ] as const;
}

describe('provisioning tools', () => {
  it('registers the five native resource tools and three legacy SDK-pilot tools', () => {
    expect(PROVISIONING_TOOL_NAMES).toEqual([
      'get_resource_providers',
      'discover_resource_options',
      'acquire_resource',
      'inspect_resource',
      'cleanup_resource',
      'acquire_proxy',
      'verify_proxy',
      'get_persona_resources',
    ]);
  });

  it('exports strict schemas for all five native tools and every provider ID', () => {
    for (const name of PROVISIONING_TOOL_NAMES.slice(0, 5)) {
      expect(provisioningToolParameters[name]).toMatchObject({
        type: 'object',
        additionalProperties: false,
      });
    }
    expect(provisioningToolParameters.discover_resource_options.required).not.toContain('field');
    expect(provisioningToolParameters.acquire_resource.required).toEqual(
      expect.arrayContaining(['personaId', 'selection', 'resourceProvider', 'idempotencyKey']),
    );
    expect(provisioningToolParameters.inspect_resource.required).toEqual(['personaId']);
    expect(provisioningToolParameters.cleanup_resource.required).toEqual(
      expect.arrayContaining(['personaId', 'resourceId', 'idempotencyKey']),
    );
    expect(provisioningToolParameters.acquire_resource.properties).toMatchObject({
      resourceProvider: { enum: [...RESOURCE_PROVIDERS] },
    });
    const legacy = JSON.stringify(provisioningToolParameters.acquire_proxy);
    expect(legacy).not.toContain('"purpose"');
    expect(legacy).not.toContain('"card_id"');
    expect(legacy).not.toContain('"address"');
  });

  it('describes unresolved requirements and canonical next options accurately', () => {
    const description = provisioningToolDescriptions.discover_resource_options;
    expect(description).toContain('requirements lists unresolved inputs');
    expect(description).toContain('next supplies canonical options for a subset');
    expect(description).toContain('Byteful, Oxylabs, and Decodo accept an empty selection');
    expect(description).toContain('Empty next means no more catalog choices');
    expect(description).toContain('retains calculated relaxations');
    expect(description).not.toContain('empty next and requirements means nothing more to discover');
  });

  it('routes provider and progressive discovery calls with an omitted field and empty selection', async () => {
    const client = makeClient();
    const tools = createProvisioningTools(client, makeOwnership());
    await named(tools, 'get_resource_providers').invoke({});
    await named(tools, 'discover_resource_options').invoke({ resourceProvider: 'byteful' });
    expect(client.providers).toHaveBeenCalled();
    expect(client.discover).toHaveBeenCalledWith({
      resourceProvider: 'byteful',
      personaId: undefined,
      selection: {},
      field: undefined,
      view: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });

  it('authorizes card discovery and passes only canonical persona scope to the client', async () => {
    const client = makeClient();
    const ownership = makeOwnership();
    const discovery = named(
      createProvisioningTools(client, ownership),
      'discover_resource_options',
    );
    for (const resourceProvider of ['agentcard', 'byoc'] as const) {
      const selection = { provider: resourceProvider };
      await discovery.invoke({ resourceProvider, personaId: 'persona-1', selection });
      expect(client.discover).toHaveBeenCalledWith({
        resourceProvider,
        personaId: 'persona-1',
        selection,
        field: undefined,
        view: undefined,
        limit: undefined,
        cursor: undefined,
      });
    }
    expect(ownership.store.getPersonaCard).toHaveBeenCalledTimes(2);
    expect(ownership.store.getPersonaCard).toHaveBeenCalledWith(ownership.scope, 'persona-1');
  });

  it('rejects unscoped card discovery, scope overrides, and BYOC secrets before any I/O', async () => {
    const client = makeClient();
    const ownership = makeOwnership();
    const discovery = named(
      createProvisioningTools(client, ownership),
      'discover_resource_options',
    );
    const invalid = [
      { resourceProvider: 'agentcard', selection: { provider: 'agentcard' } },
      { resourceProvider: 'byoc', selection: { provider: 'byoc' } },
      {
        resourceProvider: 'agentcard',
        personaId: 'persona-1',
        selection: { provider: 'agentcard', personaId: 'another-users-persona' },
      },
      {
        resourceProvider: 'byoc',
        personaId: 'persona-1',
        selection: { provider: 'byoc', orgId: 'another-org' },
      },
      {
        resourceProvider: 'byoc',
        personaId: 'persona-1',
        selection: {
          provider: 'byoc',
          card_id: 'byoc_existing',
          card_number: '4242424242424242',
          cvv: '123',
          expiry: '05/30',
        },
      },
      {
        resourceProvider: 'byoc',
        personaId: 'persona-1',
        selection: { provider: 'byoc', nested: { cvv: '123' } },
      },
    ];
    for (const input of invalid) {
      await expect(discovery.invoke(input)).rejects.toThrow();
    }
    expect(ownership.store.getPersonaCard).not.toHaveBeenCalled();
    expect(client.discover).not.toHaveBeenCalled();
  });

  it('preserves progressive requirements and exact relaxation candidates', async () => {
    const client = makeClient();
    const alternative = {
      selection: { provider: 'byteful', kind: 'isp', country: 'CA' },
      product: { network: 'isp' },
      availability: { state: 'available', checked_at: 123 },
    };
    const plan = {
      resourceProvider: 'byteful',
      selection: { country: 'ZZ' },
      next: [],
      requirements: [{ field: 'postal_code', kind: 'string', required: false, sensitive: true }],
      empty_reason: 'no_matching_resources',
      relaxations: [
        {
          changes: [{ operation: 'replace', field: 'country', value: 'CA' }],
          candidate: alternative,
        },
      ],
      page: { limit: 25, cursor: null, has_more: false },
    };
    client.discover = jest.fn(async () => ({ ok: true as const, value: plan }));
    const tools = createProvisioningTools(client, makeOwnership());
    const result = JSON.parse(
      await named(tools, 'discover_resource_options').invoke({
        resourceProvider: 'byteful',
        selection: { country: 'ZZ' },
      }),
    );
    expect(result).toEqual({ ok: true, value: plan });
    expect(result.value).not.toHaveProperty('complete');
    expect(result.value).not.toHaveProperty('candidate');

    await named(tools, 'acquire_resource').invoke({
      personaId: 'persona-1',
      resourceProvider: 'byteful',
      selection: alternative.selection,
      idempotencyKey: 'relaxed-intent-1',
    });
    expect(client.acquire).toHaveBeenCalledWith(
      'persona-1',
      alternative.selection,
      'relaxed-intent-1',
      'byteful',
    );
  });

  it('requests bounded candidate pages and returns candidates unchanged', async () => {
    const client = makeClient();
    const candidates = [
      {
        selection: { country: 'US', protocol: 'http', lifetime_seconds: 3600 },
        product: { network: 'residential' },
        availability: { state: 'unverified', checked_at: 123 },
      },
    ];
    const value = {
      selection: { country: 'US' },
      next: [],
      requirements: [],
      empty_reason: null,
      relaxations: [],
      candidates,
      page: { limit: 1, cursor: '1', has_more: true },
    };
    client.discover = jest.fn(async () => ({ ok: true as const, value }));
    const tools = createProvisioningTools(client, makeOwnership());
    const result = JSON.parse(
      await named(tools, 'discover_resource_options').invoke({
        resourceProvider: 'decodo',
        selection: { country: 'US' },
        view: 'candidates',
        limit: 1,
        cursor: '0',
      }),
    );
    expect(client.discover).toHaveBeenCalledWith({
      resourceProvider: 'decodo',
      personaId: undefined,
      selection: { country: 'US' },
      field: undefined,
      view: 'candidates',
      limit: 1,
      cursor: '0',
    });
    expect(result).toEqual({ ok: true, value });
  });

  it('separates legacy discovery parameters and paginates progressive options', async () => {
    const client = makeClient();
    const discovery = named(
      createProvisioningTools(client, makeOwnership()),
      'discover_resource_options',
    );
    await expect(
      discovery.invoke({ resourceProvider: 'decodo', field: 'cities', view: 'candidates' }),
    ).rejects.toThrow();
    await expect(
      discovery.invoke({ resourceProvider: 'decodo', field: 'cities', limit: 10 }),
    ).rejects.toThrow();
    await expect(
      discovery.invoke({ resourceProvider: 'decodo', view: 'candidates', limit: 101 }),
    ).rejects.toThrow();
    expect(client.discover).not.toHaveBeenCalled();

    await discovery.invoke({ resourceProvider: 'decodo', limit: 10, cursor: '10' });
    expect(client.discover).toHaveBeenCalledWith({
      resourceProvider: 'decodo',
      personaId: undefined,
      selection: {},
      field: undefined,
      view: undefined,
      limit: 10,
      cursor: '10',
    });
  });

  it('acquires valid exact selections for all eight providers with persona ownership', async () => {
    const client = makeClient();
    const acquisition = named(createProvisioningTools(client, makeOwnership()), 'acquire_resource');
    for (const [index, input] of validAcquisitions().entries()) {
      await acquisition.invoke({
        ...input,
        personaId: 'persona-1',
        idempotencyKey: `intent-${index}`,
      });
    }
    expect(client.acquire).toHaveBeenCalledTimes(8);
    validAcquisitions().forEach((input, index) => {
      expect(client.acquire).toHaveBeenNthCalledWith(
        index + 1,
        'persona-1',
        input.selection,
        `intent-${index}`,
        input.resourceProvider,
      );
    });
  });

  it('enforces provider-specific acquisition fields and rejects BYOC secrets before ownership or I/O', async () => {
    const client = makeClient();
    const ownership = makeOwnership();
    const acquisition = named(createProvisioningTools(client, ownership), 'acquire_resource');
    const invalid = [
      {
        resourceProvider: 'pikasim',
        selection: { purpose: 'rental', expectedPrice: 1 },
      },
      {
        resourceProvider: 'pikasim',
        selection: { purpose: 'otp', serviceId: 'service', expectedPrice: 1 },
      },
      {
        resourceProvider: 'sms1001',
        selection: { purpose: 'otp', service: 'telegram', country: 'us', expectedPrice: 1 },
      },
      {
        resourceProvider: 'agentcard',
        selection: { amount: 10, amount_dollars: 10 },
      },
      { resourceProvider: 'byoc', selection: {} },
      {
        resourceProvider: 'byoc',
        selection: {
          card_id: 'byoc_existing',
          card_number: '4242424242424242',
          cvv: '123',
          expiry: '05/30',
        },
      },
      {
        resourceProvider: 'byteful',
        selection: { provider: 'byteful', kind: 'isp' },
      },
      {
        resourceProvider: 'oxylabs',
        selection: { provider: 'oxylabs', kind: 'isp', target: { asn: 12345 } },
      },
      {
        resourceProvider: 'decodo',
        selection: { country: 'US', lifetime_seconds: 3600 },
      },
      {
        resourceProvider: 'manual.email',
        selection: { address: 'owned@example.test', control_confirmed: false },
      },
    ];
    for (const [index, input] of invalid.entries()) {
      await expect(
        acquisition.invoke({
          ...input,
          personaId: 'persona-1',
          idempotencyKey: `invalid-${index}`,
        }),
      ).rejects.toThrow();
    }
    expect(client.acquire).not.toHaveBeenCalled();
    expect(ownership.store.getPersonaCard).not.toHaveBeenCalled();
  });

  it('requires a persona and a canonical stable idempotency key for acquisition', async () => {
    const acquisition = named(
      createProvisioningTools(makeClient(), makeOwnership()),
      'acquire_resource',
    );
    await expect(
      acquisition.invoke({
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: 'intent-1',
      }),
    ).rejects.toThrow(/personaId/);
    await expect(
      acquisition.invoke({
        personaId: 'persona-1',
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: ' whitespace ',
      }),
    ).rejects.toThrow();
  });

  it('authorizes every persona-scoped native and legacy operation before provisioning I/O', async () => {
    const client = makeClient();
    const ownership = makeOwnership();
    const tools = createProvisioningTools(client, ownership);
    const requests: Array<[string, unknown]> = [
      [
        'discover_resource_options',
        {
          personaId: 'another-users-persona',
          selection: { provider: 'byoc' },
          resourceProvider: 'byoc',
        },
      ],
      [
        'acquire_resource',
        {
          personaId: 'another-users-persona',
          selection: { provider: 'byteful', kind: 'isp', country: 'us' },
          resourceProvider: 'byteful',
          idempotencyKey: 'intent-1',
        },
      ],
      ['inspect_resource', { personaId: 'another-users-persona' }],
      [
        'inspect_resource',
        {
          personaId: 'another-users-persona',
          resourceId: 'resource-1',
          resourceProvider: 'decodo',
          idempotencyKey: 'inspect-1',
        },
      ],
      [
        'cleanup_resource',
        {
          personaId: 'another-users-persona',
          resourceId: 'resource-1',
          idempotencyKey: 'cleanup-1',
        },
      ],
      [
        'acquire_proxy',
        {
          personaId: 'another-users-persona',
          selection: { provider: 'byteful', kind: 'isp', country: 'us' },
          resourceProvider: 'byteful',
          idempotencyKey: 'legacy-intent-1',
        },
      ],
      [
        'verify_proxy',
        {
          personaId: 'another-users-persona',
          resourceId: 'resource-1',
          idempotencyKey: 'verify-1',
        },
      ],
      ['get_persona_resources', { personaId: 'another-users-persona' }],
    ];
    for (const [name, input] of requests) {
      const result = JSON.parse(await named(tools, name).invoke(input));
      expect(result).toEqual({
        ok: false,
        error: {
          code: 'persona_not_found',
          message: 'Select an active Persona Creator card owned by the current user.',
        },
      });
    }
    expect(ownership.store.getPersonaCard).toHaveBeenCalledTimes(requests.length);
    expect(ownership.store.getPersonaCard).toHaveBeenCalledWith(
      ownership.scope,
      'another-users-persona',
    );
    expect(client.discover).not.toHaveBeenCalled();
    expect(client.acquire).not.toHaveBeenCalled();
    expect(client.inspect).not.toHaveBeenCalled();
    expect(client.cleanup).not.toHaveBeenCalled();
    expect(client.verify).not.toHaveBeenCalled();
    expect(client.resources).not.toHaveBeenCalled();
  });

  it('returns inventory without a resourceId and dispatches safe individual inspection', async () => {
    const client = makeClient();
    const inspection = named(createProvisioningTools(client, makeOwnership()), 'inspect_resource');
    await inspection.invoke({ personaId: 'persona-1' });
    expect(client.resources).toHaveBeenCalledWith('persona-1');
    expect(client.inspect).not.toHaveBeenCalled();

    for (const provider of RESOURCE_PROVIDERS.filter((provider) => provider !== 'byoc')) {
      (client.resources as jest.Mock).mockResolvedValue({
        ok: true,
        value: { resources: [{ id: 'resource-1', provider }] },
      });
      await inspection.invoke({
        personaId: 'persona-1',
        resourceId: 'resource-1',
        resourceProvider: provider,
        idempotencyKey: `inspect-${provider}`,
      });
      expect(client.inspect).toHaveBeenCalledWith(
        'persona-1',
        'resource-1',
        provider,
        `inspect-${provider}`,
      );
    }

    const before = (client.inspect as jest.Mock).mock.calls.length;
    (client.resources as jest.Mock).mockResolvedValue({
      ok: true,
      value: { resources: [{ id: 'resource-1', provider: 'byoc' }] },
    });
    const byoc = JSON.parse(
      await inspection.invoke({
        personaId: 'persona-1',
        resourceId: 'resource-1',
        resourceProvider: 'byoc',
        idempotencyKey: 'inspect-byoc',
      }),
    );
    expect(byoc).toMatchObject({ error: { code: 'unsupported_inspection' } });
    expect(client.inspect).toHaveBeenCalledTimes(before);
  });

  it('infers the provider and idempotency key for individual inspection', async () => {
    const client = makeClient();
    (client.resources as jest.Mock).mockResolvedValue({
      ok: true,
      value: { resources: [{ id: 'resource-1', provider: 'oxylabs' }] },
    });
    const inspection = named(createProvisioningTools(client, makeOwnership()), 'inspect_resource');
    await inspection.invoke({ personaId: 'persona-1', resourceId: 'resource-1' });
    expect(client.inspect).toHaveBeenCalledWith(
      'persona-1',
      'resource-1',
      'oxylabs',
      'inspect-resource-1',
    );
  });

  it('rejects a supplied inspection provider that disagrees with inventory', async () => {
    const client = makeClient();
    (client.resources as jest.Mock).mockResolvedValue({
      ok: true,
      value: { resources: [{ id: 'resource-1', provider: 'byoc' }] },
    });
    const inspection = named(createProvisioningTools(client, makeOwnership()), 'inspect_resource');
    const result = JSON.parse(
      await inspection.invoke({
        personaId: 'persona-1',
        resourceId: 'resource-1',
        resourceProvider: 'agentcard',
      }),
    );
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'resource_provider_mismatch',
        message: 'The supplied provider does not match this persona inventory resource.',
      },
    });
    expect(client.inspect).not.toHaveBeenCalled();
  });

  it('cannot invoke arbitrary lifecycle actions or message retrieval through inspection', async () => {
    const client = makeClient();
    const inspection = named(createProvisioningTools(client, makeOwnership()), 'inspect_resource');
    await expect(
      inspection.invoke({
        personaId: 'persona-1',
        resourceId: 'resource-1',
        resourceProvider: 'pikasim',
        idempotencyKey: 'inspect-1',
        action: 'messages',
      }),
    ).rejects.toThrow();
    expect(client.verify).not.toHaveBeenCalled();
  });

  it('routes approved cleanup with exact args through the owned resource', async () => {
    const client = makeClient();
    const cleanup = named(createProvisioningTools(client, makeOwnership()), 'cleanup_resource');
    const args = { provider: 'oxylabs', kind: 'proxy', orderId: 'external-1' };
    await cleanup.invoke({
      personaId: 'persona-1',
      resourceId: 'resource-1',
      idempotencyKey: 'cleanup-1',
      args,
    });
    expect(client.cleanup).toHaveBeenCalledWith('persona-1', 'resource-1', 'cleanup-1', args);
  });

  it('keeps legacy proxy discovery, acquisition, verification, and inventory compatible', async () => {
    const client = makeClient();
    const tools = createProvisioningTools(client, makeOwnership());
    const selection = { provider: 'byteful', kind: 'isp', country: 'us' };
    await named(tools, 'discover_resource_options').invoke({
      field: 'cities',
      selection: { country: 'US' },
      resourceProvider: 'decodo',
    });
    await named(tools, 'acquire_proxy').invoke({
      personaId: 'persona-1',
      selection,
      resourceProvider: 'byteful',
      idempotencyKey: 'intent-1',
    });
    await named(tools, 'verify_proxy').invoke({
      personaId: 'persona-1',
      resourceId: 'resource-1',
      idempotencyKey: 'verify-1',
    });
    await named(tools, 'get_persona_resources').invoke({ personaId: 'persona-1' });

    expect(client.discover).toHaveBeenCalledWith({
      field: 'cities',
      selection: { country: 'US' },
      resourceProvider: 'decodo',
      personaId: undefined,
      view: undefined,
      limit: undefined,
      cursor: undefined,
    });
    expect(client.acquire).toHaveBeenCalledWith('persona-1', selection, 'intent-1', 'byteful');
    expect(client.verify).toHaveBeenCalledWith('persona-1', 'resource-1', 'verify-1');
    expect(client.resources).toHaveBeenCalledWith('persona-1');
  });

  it('returns synchronous Resource results and sanitized acquisition conflicts', async () => {
    const client = makeClient();
    const acquisition = named(createProvisioningTools(client, makeOwnership()), 'acquire_resource');
    const resource = { id: 'resource-1', persona_id: 'persona-1', status: 'ready' };
    client.acquire = jest.fn(async () => ({ ok: true as const, value: resource }));
    const input = {
      personaId: 'persona-1',
      selection: { provider: 'byteful', kind: 'isp', country: 'us' },
      resourceProvider: 'byteful',
      idempotencyKey: 'intent-1',
    };
    expect(JSON.parse(await acquisition.invoke(input))).toEqual({ ok: true, value: resource });

    client.acquire = jest.fn(async () => ({
      ok: false as const,
      error: {
        code: 'operation_fingerprint_conflict',
        message: 'Replay the identical payload or use a new key.',
      },
    }));
    expect(JSON.parse(await acquisition.invoke(input))).toEqual({
      ok: false,
      error: {
        code: 'operation_fingerprint_conflict',
        message: 'Replay the identical payload or use a new key.',
      },
    });
  });

  it('emits strict on every outgoing native and compatibility tool definition', () => {
    const model = new ChatOpenAI({
      apiKey: 'test',
      model: 'ergo',
      supportsStrictToolCalling: true,
    });
    const bound = model.bindTools(createProvisioningTools(makeClient(), makeOwnership()));
    const options = (
      bound as unknown as {
        defaultOptions: {
          tools: Array<{ function: { name: string; strict?: boolean } }>;
        };
      }
    ).defaultOptions;

    expect(options.tools.map((tool) => tool.function.name).sort()).toEqual(
      [...PROVISIONING_TOOL_NAMES].sort(),
    );
    for (const tool of options.tools) {
      expect(tool.function.strict).toBe(true);
    }
  });
});
