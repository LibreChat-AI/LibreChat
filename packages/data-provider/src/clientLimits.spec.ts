/**
 * @jest-environment jsdom
 */
import axios from 'axios';
import {
  listAgents,
  getAgentById,
  getExpandedAgentById,
  getCodeEnvironmentStatus,
} from './data-service';
import { DEFAULT_CLIENT_LIMITS, getClientLimit, setClientLimits } from './clientLimits';
import { configSchema } from './config';

describe('client timeouts', () => {
  afterEach(() => {
    setClientLimits(undefined);
    localStorage.clear();
  });

  it('uses the defaults until the startup config sets values', () => {
    expect(getClientLimit('refreshMs')).toBe(DEFAULT_CLIENT_LIMITS.refreshMs);
    setClientLimits({ refreshMs: 90_000 });
    expect(getClientLimit('refreshMs')).toBe(90_000);
    expect(getClientLimit('ttsMs')).toBe(DEFAULT_CLIENT_LIMITS.ttsMs);
  });

  it('defaults upload concurrency to three and accepts an override', () => {
    expect(getClientLimit('uploadConcurrency')).toBe(3);
    setClientLimits({ uploadConcurrency: 5 });
    expect(getClientLimit('uploadConcurrency')).toBe(5);
  });

  it('waits three seconds for a logout retry unless configured otherwise', () => {
    expect(getClientLimit('logoutRetryMs')).toBe(3_000);
    setClientLimits({ logoutRetryMs: 8_000 });
    expect(getClientLimit('logoutRetryMs')).toBe(8_000);
  });

  it('ends a code workspace status request after fifteen seconds unless configured otherwise', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
    await getCodeEnvironmentStatus('vm');
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining('/vm/status'), {
      timeout: 15_000,
    });
    setClientLimits({ codeStatusMs: 20_000 });
    await getCodeEnvironmentStatus('vm');
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining('/vm/status'), {
      timeout: 20_000,
    });
    get.mockRestore();
  });

  it.each([
    ['the agent list', () => listAgents({ requiredPermission: 1 })],
    ['one agent', () => getAgentById({ agent_id: 'agent_1' })],
    ["an agent's settings", () => getExpandedAgentById({ agent_id: 'agent_1' })],
  ])('ends a request for %s after thirty seconds unless configured otherwise', async (_, load) => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
    await load();
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining('/api/agents'), {
      timeout: 30_000,
    });
    setClientLimits({ agentMs: 90_000 });
    await load();
    expect(get).toHaveBeenLastCalledWith(expect.stringContaining('/api/agents'), {
      timeout: 90_000,
    });
    get.mockRestore();
  });

  it('falls back to defaults for invalid values', () => {
    setClientLimits({ refreshMs: -5 });
    expect(getClientLimit('refreshMs')).toBe(30_000);
  });

  it('keeps the published values for the next page load', () => {
    setClientLimits({ refreshMs: 45_000 });
    expect(JSON.parse(localStorage.getItem('librechat:clientLimits') ?? '{}')).toEqual({
      refreshMs: 45_000,
    });
  });

  it('is accepted by configSchema', () => {
    expect(configSchema.shape.clientLimits.safeParse({ cloudfrontMs: 20_000 }).success).toBe(true);
    expect(configSchema.shape.clientLimits.safeParse({ cloudfrontMs: 0 }).success).toBe(false);
    expect(configSchema.shape.clientLimits.safeParse({ logoutRetryMs: 5_000 }).success).toBe(true);
  });
});
