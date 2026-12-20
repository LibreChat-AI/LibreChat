jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return jest.requireActual('@librechat/data-schemas');
});

import { logger } from '@librechat/data-schemas';
import type { MemoryProvider, MemoryRecord, MemoryResult } from './mem0';
import { extractMem0Turn, resolveMem0Turn, retrieveMem0Context } from './orchestrator';

const USER = 'employee-a';

function record(text: string, agentId?: string): MemoryRecord {
  return { id: text, text, userId: USER, ...(agentId ? { agentId } : {}) };
}

function provider(
  search: MemoryProvider['search'],
  add: MemoryProvider['add'] = async () => ({ ok: true, value: [] }),
): MemoryProvider {
  return {
    search,
    add,
    update: jest.fn(),
    delete: jest.fn(),
    getAll: jest.fn(),
    deleteAll: jest.fn(),
  };
}

const mem0Config = {
  provider: 'mem0' as const,
  mem0: { apiUrl: 'https://mem0.example.com' },
};

describe('resolveMem0Turn', () => {
  it('keeps Mongo when Mem0 is not selected', () => {
    expect(resolveMem0Turn(undefined)).toEqual({ active: false });
    expect(resolveMem0Turn({ provider: 'mongo' })).toEqual({ active: false });
  });

  it('does not retrieve or extract until each flag is on', () => {
    expect(resolveMem0Turn(mem0Config)).toMatchObject({
      active: true,
      retrieve: false,
      extract: false,
    });
    expect(
      resolveMem0Turn({
        ...mem0Config,
        mem0: { ...mem0Config.mem0, autoRetrieve: true, autoExtract: true },
      }),
    ).toMatchObject({ retrieve: true, extract: true });
  });

  it('reads a temporary turn and does not write it', () => {
    expect(
      resolveMem0Turn(
        { ...mem0Config, mem0: { ...mem0Config.mem0, autoRetrieve: true, autoExtract: true } },
        { temporary: true },
      ),
    ).toMatchObject({ retrieve: true, extract: false });
  });

  it('does not fall through to Mongo when the Mem0 URL cannot be called', () => {
    expect(resolveMem0Turn({ provider: 'mem0', mem0: { apiUrl: 'not a url' } })).toEqual({
      active: true,
      retrieve: false,
      extract: false,
    });
  });
});

describe('retrieveMem0Context', () => {
  it('returns matching text inside the token budget and keeps the agent scope', async () => {
    const search = jest.fn(
      async (): Promise<MemoryResult<MemoryRecord[]>> => ({
        ok: true,
        value: [record('alpha'), record('beta')],
      }),
    );
    const text = await retrieveMem0Context({
      provider: provider(search),
      userId: USER,
      agentId: 'agent-1',
      query: 'preferences',
      maxContextTokens: 5,
      countTokens: (value) => value.length,
    });

    expect(text).toBe('alpha');
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, agentId: 'agent-1', query: 'preferences' }),
    );
  });

  it('includes nothing when the first record exceeds the budget', async () => {
    const text = await retrieveMem0Context({
      provider: provider(async () => ({ ok: true, value: [record('too-long')] })),
      userId: USER,
      query: 'preferences',
      maxContextTokens: 3,
      countTokens: (value) => value.length,
    });
    expect(text).toBe('');
  });

  it('returns undefined when search fails so the chat does not announce an empty store', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const text = await retrieveMem0Context({
      provider: provider(async () => ({ ok: false, error: { code: 'unavailable' } })),
      userId: USER,
      query: 'secret preference',
      countTokens: () => 1,
    });
    expect(text).toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret preference');
    warn.mockRestore();
  });

  it('does not search when the user message is empty', async () => {
    const search = jest.fn();
    await expect(
      retrieveMem0Context({ provider: provider(search), userId: USER, query: '   ' }),
    ).resolves.toBe('');
    expect(search).not.toHaveBeenCalled();
  });
});

describe('extractMem0Turn', () => {
  it('stores the finished user and assistant text for that employee', async () => {
    const add = jest.fn(
      async (): Promise<MemoryResult<MemoryRecord[]>> => ({
        ok: true,
        value: [],
      }),
    );
    await extractMem0Turn({
      provider: provider(jest.fn(), add),
      userId: USER,
      agentId: 'agent-1',
      userText: 'I prefer short answers',
      assistantText: 'I will keep them short.',
    });
    expect(add).toHaveBeenCalledWith({
      userId: USER,
      agentId: 'agent-1',
      messages: [
        { role: 'user', content: 'I prefer short answers' },
        { role: 'assistant', content: 'I will keep them short.' },
      ],
    });
  });

  it('skips a turn that matches a memory PII rule and does not throw when the write fails', async () => {
    const add = jest.fn(async () => {
      throw new Error('mem0 down');
    });
    const filters = {
      memories: {
        pii: { customPatterns: [{ id: 'org', label: 'org token', regex: 'ORG-[A-Z]+' }] },
      },
    };
    await expect(
      extractMem0Turn({
        provider: provider(jest.fn(), add),
        userId: USER,
        userText: 'token ORG-SECRET',
        assistantText: 'stored',
        filters,
      }),
    ).resolves.toBeUndefined();
    expect(add).not.toHaveBeenCalled();

    await expect(
      extractMem0Turn({
        provider: provider(jest.fn(), add),
        userId: USER,
        userText: 'I prefer short answers',
        assistantText: 'ok',
      }),
    ).resolves.toBeUndefined();
    expect(add).toHaveBeenCalledTimes(1);
  });
});
