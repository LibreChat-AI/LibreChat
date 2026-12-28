import { primeResumeSkills, primedSkillNames } from './skills';

const skillCall = (skillName: string) => ({
  type: 'tool_call',
  tool_call: { name: 'skill', args: JSON.stringify({ skillName }) },
});

describe('primedSkillNames', () => {
  it('lists the skills a turn primed from its branch history', () => {
    const skills = new Map([
      ['earlier', 'body'],
      ['another', 'body'],
    ]);
    expect(primedSkillNames({ skills })).toEqual(['earlier', 'another']);
  });

  it('is empty when the turn primed nothing', () => {
    expect(primedSkillNames(undefined)).toEqual([]);
    expect(primedSkillNames({})).toEqual([]);
  });
});

describe('primeResumeSkills', () => {
  const sessions = new Map([['execute_code', { session_id: 's', files: [] }]]);
  const seedContent = [skillCall('paused')];

  it("primes the paused turn's skills with the branch's stored ones", async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    await expect(
      primeResumeSkills({ seedContent, skillNames: ['earlier', 'earlier', 'another'], prime }),
    ).resolves.toBe(sessions);
    expect(prime).toHaveBeenCalledWith(
      [{ role: 'assistant', content: seedContent }],
      ['earlier', 'another', 'paused'],
    );
  });

  it('primes the stored skills when the paused turn invoked none', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    await primeResumeSkills({ seedContent: [], skillNames: ['earlier'], prime });
    expect(prime).toHaveBeenCalledWith([], ['earlier']);
  });

  it("primes the paused turn's skills alone for a job paused without stored names", async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    await primeResumeSkills({ seedContent, skillNames: undefined, prime });
    expect(prime).toHaveBeenCalledWith([{ role: 'assistant', content: seedContent }], ['paused']);
  });

  it('keeps only string names read back from the job store', async () => {
    const prime = jest.fn().mockResolvedValue({ initialSessions: sessions });
    const stored = ['earlier', '', 7, null] as unknown as string[];
    await primeResumeSkills({ seedContent: [], skillNames: stored, prime });
    expect(prime).toHaveBeenCalledWith([], ['earlier']);

    prime.mockClear();
    await primeResumeSkills({ seedContent, skillNames: 'earlier' as unknown as string[], prime });
    expect(prime).toHaveBeenCalledWith([{ role: 'assistant', content: seedContent }], ['paused']);
  });

  it('primes nothing when skills are not enabled for the run', async () => {
    await expect(
      primeResumeSkills({ seedContent, skillNames: ['earlier'], prime: undefined }),
    ).resolves.toBeUndefined();
  });

  it('primes nothing when there is nothing to restore', async () => {
    const prime = jest.fn();
    await expect(
      primeResumeSkills({ seedContent: undefined, skillNames: [], prime }),
    ).resolves.toBeUndefined();
    expect(prime).not.toHaveBeenCalled();
  });

  it('lets a priming failure reach the caller', async () => {
    const prime = jest.fn().mockRejectedValue(new Error('content filter'));
    await expect(primeResumeSkills({ seedContent, skillNames: [], prime })).rejects.toThrow(
      'content filter',
    );
  });
});
