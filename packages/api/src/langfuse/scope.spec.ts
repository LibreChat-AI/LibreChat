import type { AppConfig } from '@librechat/data-schemas';
import { getLangfuseTraceMessageFields } from './destinations';
import { isLangfuseScopeExcluded } from './policy';

const appConfig = (scope?: 'all' | 'agents') =>
  ({ langfuse: { trace: scope ? { scope } : {} } }) as unknown as AppConfig;

describe('isLangfuseScopeExcluded', () => {
  it.each([
    [undefined, 'ephemeral_abc', false],
    ['all', 'ephemeral_abc', false],
    ['agents', 'ephemeral_abc', true],
    ['agents', undefined, true],
    ['agents', null, true],
    ['agents', 'agent_abc123', false],
  ])('scope %s with agent %s -> excluded %s', (scope, agentId, excluded) => {
    expect(isLangfuseScopeExcluded(scope, agentId)).toBe(excluded);
  });
});

describe('getLangfuseTraceMessageFields scope', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    delete process.env.LANGFUSE_TRACING_ENABLED;
    delete process.env.LANGFUSE_SAMPLE_RATE;
    delete process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_SECRET_KEY;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('records a plain model chat as unsampled so feedback sends no score', async () => {
    const fields = await getLangfuseTraceMessageFields(appConfig('agents'), 'msg-1', {
      agentId: 'ephemeral_abc',
    });

    expect(fields.langfuseSampled).toBe(false);
    expect(fields.langfuseDestinationIds ?? []).toEqual([]);
  });

  it('records a plain model chat as sampled when scope is unset', async () => {
    const fields = await getLangfuseTraceMessageFields(appConfig(), 'msg-1', {
      agentId: 'ephemeral_abc',
    });

    expect(fields.langfuseSampled).toBe(true);
  });

  it('records a saved agent as sampled when scope is "agents"', async () => {
    const fields = await getLangfuseTraceMessageFields(appConfig('agents'), 'msg-1', {
      agentId: 'agent_abc123',
    });

    expect(fields.langfuseSampled).toBe(true);
  });
});
