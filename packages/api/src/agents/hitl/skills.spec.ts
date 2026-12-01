import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { BranchSkillMessage } from './skills';
import {
  primeResumeSkills,
  beginResumeSkillPriming,
  startBranchSkillRead,
  loadBranchSkillNames,
  BRANCH_SKILL_SELECT,
  collectBranchSkillNames,
} from './skills';

const skillCall = (skillName: string, stringArgs = true) => ({
  type: 'tool_call',
  tool_call: {
    name: 'skill',
    args: stringArgs ? JSON.stringify({ skillName }) : { skillName },
  },
});

const message = (
  messageId: string,
  parentMessageId: string,
  skills: string[] = [],
  isCreatedByUser = false,
): BranchSkillMessage => ({
  messageId,
  parentMessageId,
  isCreatedByUser,
  content: skills.map((name) => skillCall(name)),
});

/**
 * u1 ─ a1 (alpha) ─ u2 ─ a2 (beta) ─ u3   <- the paused turn's user message
 *          └─ u2b ─ a2b (sibling)
 */
const thread: BranchSkillMessage[] = [
  message('u1', Constants.NO_PARENT, [], true),
  message('a1', 'u1', ['alpha']),
  message('u2', 'a1', [], true),
  message('a2', 'u2', ['beta']),
  message('u3', 'a2', [], true),
  message('u2b', 'a1', [], true),
  message('a2b', 'u2b', ['sibling']),
];

describe('collectBranchSkillNames', () => {
  it('collects the skills invoked on the branch and none from a sibling branch', () => {
    expect(collectBranchSkillNames(thread, 'u3').sort()).toEqual(['alpha', 'beta']);
    expect(collectBranchSkillNames(thread, 'a2b').sort()).toEqual(['alpha', 'sibling']);
  });

  it('reads object args and counts a skill once', () => {
    const messages = [
      message('a1', Constants.NO_PARENT, ['alpha']),
      { ...message('a2', 'a1'), content: [skillCall('alpha', false), skillCall('gamma', false)] },
    ];
    expect(collectBranchSkillNames(messages, 'a2').sort()).toEqual(['alpha', 'gamma']);
  });

  it('ignores tool-call-shaped content in user messages', () => {
    const messages = [message('u1', Constants.NO_PARENT, ['typed-by-user'], true)];
    expect(collectBranchSkillNames(messages, 'u1')).toEqual([]);
  });

  it('stops at a missing parent, the root marker or a cycle', () => {
    expect(collectBranchSkillNames(thread, 'missing')).toEqual([]);
    expect(collectBranchSkillNames(thread, Constants.NO_PARENT)).toEqual([]);
    expect(collectBranchSkillNames(thread, null)).toEqual([]);
    const cycle = [message('a1', 'a2', ['alpha']), message('a2', 'a1', ['beta'])];
    expect(collectBranchSkillNames(cycle, 'a2').sort()).toEqual(['alpha', 'beta']);
  });
});

describe('loadBranchSkillNames', () => {
  it("reads only the owner's messages of the conversation, through the skill projection", async () => {
    const getMessages = jest.fn().mockResolvedValue(thread);
    const names = await loadBranchSkillNames(
      { conversationId: 'convo-1', userId: 'user-1', leafId: 'u3' },
      getMessages,
    );
    expect(names.sort()).toEqual(['alpha', 'beta']);
    expect(getMessages).toHaveBeenCalledWith(
      { conversationId: 'convo-1', user: 'user-1' },
      BRANCH_SKILL_SELECT,
    );
  });

  it('does not read history for a first turn', async () => {
    const getMessages = jest.fn();
    const root: string = Constants.NO_PARENT;
    for (const leafId of [undefined, null, root]) {
      await expect(
        loadBranchSkillNames({ conversationId: 'c', userId: 'u', leafId }, getMessages),
      ).resolves.toEqual([]);
    }
    expect(getMessages).not.toHaveBeenCalled();
  });
});

describe('startBranchSkillRead', () => {
  it('does not report a failed read as unhandled before it is awaited', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const read = startBranchSkillRead(
        { conversationId: 'c', userId: 'u', leafId: 'u3' },
        jest.fn().mockRejectedValue(new Error('read failed')),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      await expect(read).rejects.toThrow('read failed');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('primeResumeSkills', () => {
  const sessions = new Map([['execute_code', { session_id: 's', files: [] }]]);
  const seedContent = [skillCall('paused')];

  it('primes the paused reply and the branch skills together', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    const result = await primeResumeSkills({
      seedContent,
      branchSkillNames: Promise.resolve(['alpha', 'beta']),
      prime,
    });
    expect(result).toBe(sessions);
    expect(prime).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['alpha', 'beta'],
    );
  });

  it('primes the branch skills when the paused reply invoked none', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    await primeResumeSkills({
      seedContent: [],
      branchSkillNames: Promise.resolve(['alpha']),
      prime,
    });
    expect(prime).toHaveBeenCalledWith([], ['alpha']);
  });

  it("keeps the paused reply's skills when the history read fails", async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    const result = await primeResumeSkills({
      seedContent,
      branchSkillNames: Promise.reject(new Error('mongo down')),
      prime,
    });
    expect(result).toBe(sessions);
    expect(prime).toHaveBeenCalledWith([{ role: 'assistant', content: seedContent }], []);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to read the skills invoked earlier on the branch'),
      expect.anything(),
    );
    warn.mockRestore();
  });

  it('does not prime when there is nothing to restore', async () => {
    const prime = jest.fn();
    await expect(
      primeResumeSkills({ seedContent: [], branchSkillNames: Promise.resolve([]), prime }),
    ).resolves.toBeUndefined();
    expect(prime).not.toHaveBeenCalled();
  });

  it('lets a priming failure reach the caller', async () => {
    const prime = jest.fn().mockRejectedValue(new Error('content filter'));
    await expect(
      primeResumeSkills({ seedContent, branchSkillNames: Promise.resolve([]), prime }),
    ).rejects.toThrow('content filter');
  });
});

describe('beginResumeSkillPriming', () => {
  const sessions = new Map([['execute_code', { session_id: 's', files: [] }]]);
  const seedContent = [skillCall('paused')];
  const input = (overrides = {}) => ({
    conversationId: 'convo-1',
    user: { id: 'user-1' },
    leafId: 'u3',
    getMessages: jest.fn().mockResolvedValue(thread),
    ...overrides,
  });

  it('reads the branch as it starts and primes it with the paused reply', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    const options = input({ prime });

    const priming = beginResumeSkillPriming(options);
    expect(options.getMessages).toHaveBeenCalledWith(
      { conversationId: 'convo-1', user: 'user-1' },
      BRANCH_SKILL_SELECT,
    );
    await expect(priming.prime(seedContent)).resolves.toBe(sessions);
    expect(prime).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['beta', 'alpha'],
    );
  });

  it('reads and primes nothing when the run has no priming hook', async () => {
    const options = input();
    const priming = beginResumeSkillPriming(options);
    await expect(priming.prime(seedContent)).resolves.toBeUndefined();
    expect(options.getMessages).not.toHaveBeenCalled();
  });

  it("primes only the paused reply's skills without a signed-in user", async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    const options = input({ prime, user: undefined });
    await beginResumeSkillPriming(options).prime(seedContent);
    expect(options.getMessages).not.toHaveBeenCalled();
    expect(prime).toHaveBeenCalledWith([{ role: 'assistant', content: seedContent }], []);
  });

  it('treats a missing paused reply as empty', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    await beginResumeSkillPriming(input({ prime })).prime(undefined);
    expect(prime).toHaveBeenCalledWith([], ['beta', 'alpha']);
  });
});
