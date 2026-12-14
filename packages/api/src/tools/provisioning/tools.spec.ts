import { ChatOpenAI } from '@langchain/openai';
import type { PlanStoreMethods } from '@librechat/data-schemas';
import type { ProvisioningClient } from './client';
import { createProvisioningTools, PROVISIONING_TOOL_NAMES } from './tools';

function makeClient(): ProvisioningClient {
  const result = { ok: true as const, value: { status: 'ready' } };
  return {
    providers: jest.fn(async () => result),
    discover: jest.fn(async () => result),
    acquire: jest.fn(async () => result),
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

describe('provisioning tools', () => {
  it('exposes only provider, discovery, acquisition, verification, and inventory tools', () => {
    expect(PROVISIONING_TOOL_NAMES).toEqual([
      'get_resource_providers',
      'discover_resource_options',
      'acquire_proxy',
      'verify_proxy',
      'get_persona_resources',
    ]);
  });

  it('routes discovery, synchronous acquisition, verification, and inventory through the client', async () => {
    const client = makeClient();
    const tools = createProvisioningTools(client, makeOwnership());
    const selection = { provider: 'byteful', kind: 'isp', country: 'us' };

    await tools[0].invoke({});
    await tools[1].invoke({
      field: 'cities',
      selection: { country: 'US' },
      resourceProvider: 'decodo',
    });
    await tools[2].invoke({
      personaId: 'persona-1',
      selection,
      resourceProvider: 'byteful',
      idempotencyKey: 'intent-1',
    });
    const decodo = {
      country: 'US',
      city: 'New York',
      protocol: 'https',
      lifetime_seconds: 3600,
    };
    await tools[2].invoke({
      personaId: 'persona-1',
      selection: decodo,
      resourceProvider: 'decodo',
      idempotencyKey: 'intent-2',
    });
    await tools[3].invoke({
      personaId: 'persona-1',
      resourceId: 'resource-1',
      idempotencyKey: 'verify-1',
    });
    await tools[4].invoke({ personaId: 'persona-1' });

    expect(client.providers).toHaveBeenCalled();
    expect(client.discover).toHaveBeenCalledWith('cities', { country: 'US' }, 'decodo');
    expect(client.acquire).toHaveBeenCalledWith('persona-1', selection, 'intent-1', 'byteful');
    expect(client.acquire).toHaveBeenCalledWith('persona-1', decodo, 'intent-2', 'decodo');
    expect(client.verify).toHaveBeenCalledWith('persona-1', 'resource-1', 'verify-1');
    expect(client.resources).toHaveBeenCalledWith('persona-1');
  });

  it('returns the synchronous Resource result from acquisition', async () => {
    const client = makeClient();
    const resource = { id: 'resource-1', persona_id: 'persona-1', status: 'ready' };
    client.acquire = jest.fn(async () => ({ ok: true as const, value: resource }));
    const tools = createProvisioningTools(client, makeOwnership());
    const result = JSON.parse(
      await tools[2].invoke({
        personaId: 'persona-1',
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: 'intent-1',
      }),
    );
    expect(result).toEqual({ ok: true, value: resource });
  });

  it('requires an explicit supplier and product plus a valid idempotency key for acquisition', async () => {
    const tools = createProvisioningTools(makeClient(), makeOwnership());
    await expect(
      tools[2].invoke({ selection: { country: 'us' }, idempotencyKey: 'intent-1' }),
    ).rejects.toThrow();
    await expect(
      tools[2].invoke({
        personaId: 'persona-1',
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: ' whitespace ',
      }),
    ).rejects.toThrow();
    await expect(
      tools[2].invoke({
        personaId: 'persona-1',
        selection: { country: 'US', lifetime_seconds: 3600 },
        resourceProvider: 'decodo',
        idempotencyKey: 'intent-2',
      }),
    ).rejects.toThrow();
    await expect(
      tools[1].invoke({
        field: 'cities',
        selection: { probe: true },
        resourceProvider: 'proxy',
      }),
    ).rejects.toThrow();
  });

  it('requires a persona before acquisition', async () => {
    const tools = createProvisioningTools(makeClient(), makeOwnership());
    await expect(
      tools[2].invoke({
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: 'intent-1',
      }),
    ).rejects.toThrow(/personaId/);
  });

  it('rejects an inaccessible card without calling provisioning', async () => {
    const client = makeClient();
    const ownership = makeOwnership();
    const tools = createProvisioningTools(client, ownership);
    const result = JSON.parse(
      await tools[2].invoke({
        personaId: 'another-users-persona',
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: 'intent-1',
      }),
    );
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'persona_not_found',
        message: 'Select an active Persona Creator card owned by the current user.',
      },
    });
    expect(ownership.store.getPersonaCard).toHaveBeenCalledWith(
      ownership.scope,
      'another-users-persona',
    );
    expect(client.acquire).not.toHaveBeenCalled();
  });

  it('returns sanitized acquisition conflicts without hiding the stable code', async () => {
    const client = makeClient();
    client.acquire = jest.fn(async () => ({
      ok: false as const,
      error: {
        code: 'operation_fingerprint_conflict',
        message: 'Replay the identical payload or use a new key.',
      },
    }));
    const tools = createProvisioningTools(client, makeOwnership());
    const result = JSON.parse(
      await tools[2].invoke({
        personaId: 'persona-1',
        selection: { provider: 'byteful', kind: 'isp', country: 'us' },
        resourceProvider: 'byteful',
        idempotencyKey: 'intent-1',
      }),
    );
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'operation_fingerprint_conflict',
        message: 'Replay the identical payload or use a new key.',
      },
    });
  });

  it('emits strict on every outgoing tool definition', () => {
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
