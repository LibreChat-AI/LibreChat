import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { FormatTranscriptParams, Transcript } from './transcript';
import { MAX_PRIMED_SKILLS_PER_TURN } from './skills';
import { formatTranscript } from './transcript';

type Formatted = { messages: HumanMessage[]; indexTokenCountMap?: Record<number, number> };

const skill = (name: string) => ({ name, body: `About ${name}` });

function run(params: Partial<FormatTranscriptParams<Formatted>> = {}): {
  transcript: Transcript<Formatted>;
  known: { tools: Set<string>; fresh: Set<string> };
  warn: jest.Mock;
} {
  const warn = jest.fn();
  let known = { tools: new Set<string>(), fresh: new Set<string>() };
  const transcript = formatTranscript<Formatted>({
    rows: [],
    primary: { tools: [{ name: 'search' }] },
    skillAgents: [],
    format: (given) => {
      known = given;
      return {
        messages: [new HumanMessage('Earlier'), new HumanMessage('Question')],
        indexTokenCountMap: { 0: 3, 1: 5 },
      };
    },
    logger: { warn },
    label: 'Test',
    ...params,
  });
  return { transcript, known, warn };
}

const texts = ({ formatted }: Transcript<Formatted>) =>
  formatted.messages.map(({ content }) => String(content));

describe('formatTranscript', () => {
  it('lets the tools of every agent and of the host go back', () => {
    const { transcript, known } = run({
      others: [{ tools: [{ name: 'read' }] }],
      hostTools: ['poll'],
    });

    expect([...known.tools]).toEqual(expect.arrayContaining(['search', 'read', 'poll']));
    expect(known.tools.has('gone')).toBe(false);
    expect(transcript.tools).toBe(known.tools);
  });

  it('adds nothing for an agent without skills', () => {
    const { transcript, known } = run();

    expect(texts(transcript)).toEqual(['Earlier', 'Question']);
    expect(transcript.indexTokenCountMap).toEqual({ 0: 3, 1: 5 });
    expect(transcript.skills).toEqual([]);
    expect(transcript.primed).toBeUndefined();
    expect(known.fresh.size).toBe(0);
  });

  it('puts the skills of the turn before the question and moves the counts along', () => {
    const { transcript, known } = run({
      primary: {
        manualSkillPrimes: [skill('picked')],
        alwaysApplySkillPrimes: [skill('standing')],
      },
    });

    const [first, standing, picked, question] = texts(transcript);
    expect([first, question]).toEqual(['Earlier', 'Question']);
    expect(standing).toContain('About standing');
    expect(picked).toContain('About picked');
    expect(transcript.indexTokenCountMap).toEqual({ 0: 3, 3: 5 });
    expect([...known.fresh].sort()).toEqual(['picked', 'standing']);
    expect(transcript.skills.map(({ name }) => name)).toEqual(['picked', 'standing']);
    expect(transcript.primed?.inserted).toBe(2);
  });

  it('adds no skills where no question is answered', () => {
    const { transcript, known } = run({
      primary: { alwaysApplySkillPrimes: [skill('standing')] },
      addSkills: false,
    });

    expect(texts(transcript)).toEqual(['Earlier', 'Question']);
    expect(transcript.skills).toEqual([]);
    expect(known.fresh.size).toBe(0);
  });

  it('warns about the skills that are over the limit, in the name of the caller', () => {
    const many = Array.from({ length: MAX_PRIMED_SKILLS_PER_TURN + 2 }, (_, at) => skill(`s${at}`));
    const { transcript, warn } = run({ primary: { alwaysApplySkillPrimes: many } });

    expect(transcript.primed?.inserted).toBe(MAX_PRIMED_SKILLS_PER_TURN);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[Test\] Dropped 2 always-apply/));
  });
});
