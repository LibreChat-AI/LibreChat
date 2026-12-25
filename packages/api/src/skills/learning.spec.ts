import type { HookCallback } from '@librechat/agents';
import type { SkillLearningDeps, SkillLearningTarget, GuidedSkill } from './learning';
import type { ServerRequest } from '~/types';
import { authorizeSkillWrite, resolveSkillLearningRun, shouldGuideSkill } from './learning';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { isToolAllowAlwaysEligible } from '~/agents/hitl/allow';
import { captureChatTurnOrigin } from '~/agents/chat/origin';

type Input = Parameters<HookCallback<'PreToolUse'>>[0];

const AGENT = { id: 'agent_a', skillAuthoringAvailable: true, accessibleSkillIds: ['skill_1'] };

function makeReq({
  learning = { enabled: true },
  temporary = false,
}: { learning?: Record<string, unknown>; temporary?: boolean } = {}): ServerRequest {
  return {
    user: { id: 'user_1' },
    body: { isTemporary: temporary },
    config: { endpoints: { agents: { skills: { learning } } } },
  } as unknown as ServerRequest;
}

/** A run an event, channel or schedule started. */
function triggeredReq(): ServerRequest {
  const req = makeReq();
  captureChatTurnOrigin(req, { triggered: true });
  return req;
}

function makeDeps(rows: SkillLearningTarget[], editable = true): SkillLearningDeps {
  return {
    findSkillsByName: async () => rows,
    canEditSkill: async () => editable,
  };
}

function call(path: string, id = 'call_1', toolName = 'edit_file'): Input {
  return { toolName, toolInput: { path }, toolUseId: id } as unknown as Input;
}

const reviewSkill = { _id: 'skill_1', learning: 'review' as const, source: 'inline' };

describe('skill learning gate', () => {
  it('does nothing when learning is disabled', () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: false } }),
      agents: [AGENT],
      deps: makeDeps([reviewSkill]),
    });
    expect(run).toBeUndefined();
  });

  it.each(['inline', 'marketplace'])(
    'asks before a write to an owned %s skill in review mode',
    async (source) => {
      const run = resolveSkillLearningRun({
        req: makeReq(),
        agents: [AGENT],
        deps: makeDeps([{ ...reviewSkill, source, author: 'user_1' }]),
      });
      const output = await run!.hook(true)(
        call('skills/style/SKILL.md'),
        new AbortController().signal,
      );
      expect(output.decision).toBe('ask');
      expect(output.allowedDecisions).toEqual(['approve', 'reject']);
    },
  );

  it('keeps writes to off skills and sandbox files unchanged', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([{ _id: 'skill_2', learning: 'off', source: 'inline' }]),
    });
    const hook = run!.hook(true);
    const signal = new AbortController().signal;
    expect(await hook(call('skills/style/SKILL.md'), signal)).toEqual({});
    expect(await hook(call('notes/todo.md'), signal)).toEqual({});
  });

  it('denies instead of asking when the run cannot pause', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([reviewSkill]),
    });
    const output = await run!.hook(false)(
      call('skills/style/SKILL.md'),
      new AbortController().signal,
    );
    expect(output.decision).toBe('deny');
  });

  it('denies skill writes in a temporary chat', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ temporary: true }),
      agents: [AGENT],
      deps: makeDeps([reviewSkill]),
    });
    const output = await run!.hook(true)(
      call('skills/style/SKILL.md'),
      new AbortController().signal,
    );
    expect(output.decision).toBe('deny');
  });

  it('asks when the target cannot be resolved instead of failing open', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: {
        findSkillsByName: async () => {
          throw new Error('db down');
        },
        canEditSkill: async () => true,
      },
    });
    const output = await run!.hook(true)(
      call('skills/style/SKILL.md'),
      new AbortController().signal,
    );
    expect(output.decision).toBe('ask');
  });

  it('asks for every model write when the admin requires review', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: makeDeps([]),
    });
    const output = await run!.hook(true)(
      call('skills/new-skill/SKILL.md', 'call_1', 'create_file'),
      new AbortController().signal,
    );
    expect(output.decision).toBe('ask');
  });
  it('ignores a same-named review skill the executing agent cannot reach', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [{ ...AGENT, accessibleSkillIds: ['skill_off'] }],
      deps: makeDeps([
        { _id: 'skill_off', learning: 'off', source: 'inline' },
        { _id: 'skill_other', author: 'user_2', learning: 'review', source: 'inline' },
      ]),
    });
    const input = { ...call('skills/style/SKILL.md'), executingAgentId: 'agent_a' } as Input;
    expect(await run!.hook(true)(input, new AbortController().signal)).toEqual({});
  });

  it('asks for a lazy subagent whose skill scope is not known yet', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [
        { id: 'primary', lazySubagentConfigs: [{ id: 'lazy', skillAuthoringAvailable: true }] },
      ],
      deps: makeDeps([{ ...reviewSkill, author: 'user_2' }]),
    });
    const input = { ...call('skills/style/SKILL.md'), executingAgentId: 'lazy' } as Input;
    expect((await run!.hook(true)(input, new AbortController().signal)).decision).toBe('ask');
  });

  it('gates a skill-authoring subagent even when the primary agent cannot author', () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [
        { id: 'primary', subagentAgentConfigs: [{ id: 'child', skillAuthoringAvailable: true }] },
      ],
      deps: makeDeps([reviewSkill]),
    });
    expect(run?.admission[0].agentIds?.has('child')).toBe(true);
  });
});

describe('skill write authority', () => {
  it('refuses a write to a review skill that the hook never reviewed', () => {
    const result = authorizeSkillWrite({
      req: makeReq(),
      toolCallId: 'call_unknown',
      name: 'style',
      skill: reviewSkill,
    });
    expect(result.ok).toBe(false);
  });

  it('refuses an approved call whose target resolved to a different skill', async () => {
    const req = makeReq();
    const run = resolveSkillLearningRun({ req, agents: [AGENT], deps: makeDeps([reviewSkill]) });
    await run!.hook(true)(call('skills/style/SKILL.md', 'call_9'), new AbortController().signal);
    const result = authorizeSkillWrite({
      req,
      toolCallId: 'call_9',
      name: 'style',
      skill: { ...reviewSkill, _id: 'skill_other' },
    });
    expect(result.ok).toBe(false);
  });

  it('applies a reviewed write to the skill the hook resolved', async () => {
    const req = makeReq();
    const run = resolveSkillLearningRun({ req, agents: [AGENT], deps: makeDeps([reviewSkill]) });
    await run!.hook(true)(call('skills/style/SKILL.md', 'call_9'), new AbortController().signal);
    const result = authorizeSkillWrite({
      req,
      toolCallId: 'call_9',
      name: 'style',
      skill: reviewSkill,
    });
    expect(result).toMatchObject({ ok: true, reviewed: true, mode: 'review' });

    const input = { ...call('skills/style/SKILL.md', 'call_10'), executingAgentId: 'agent_b' };
    await run!.hook(true)(input as Input, new AbortController().signal);
    expect(
      authorizeSkillWrite({ req, toolCallId: 'call_10', name: 'style', skill: reviewSkill }),
    ).toMatchObject({ ok: true, origin: { agentId: 'agent_b' } });
  });

  it('admits a reviewed file write to a skill the same approved batch created', async () => {
    const req = makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } });
    const run = resolveSkillLearningRun({ req, agents: [AGENT], deps: makeDeps([]) });
    await run!.hook(true)(
      call('skills/fresh/references/guide.md', 'call_file', 'create_file'),
      new AbortController().signal,
    );
    const created = { _id: 'skill_new', author: 'user_1', learning: null, source: 'inline' };
    expect(
      authorizeSkillWrite({ req, toolCallId: 'call_file', name: 'fresh', skill: created }).ok,
    ).toBe(true);
    expect(
      authorizeSkillWrite({
        req,
        toolCallId: 'call_file',
        name: 'fresh',
        skill: { ...created, author: 'user_2' },
      }).ok,
    ).toBe(false);
  });

  it('leaves writes to off skills as they are today', () => {
    const result = authorizeSkillWrite({
      req: makeReq(),
      toolCallId: 'call_1',
      name: 'style',
      skill: { _id: 'skill_2', learning: 'off' },
    });
    expect(result).toMatchObject({ ok: true, reviewed: false });
  });
});

describe('skill learning approval policy', () => {
  it('turns approval on in bypass mode without overriding an explicit endpoint kill switch', () => {
    expect(resolveToolApprovalPolicy({ skillLearning: true })).toEqual({
      enabled: true,
      mode: 'bypass',
    });
    expect(
      resolveToolApprovalPolicy({ endpoint: { enabled: false }, skillLearning: true })?.enabled,
    ).toBe(false);
  });

  it('never offers "Always allow" for the skill write tools', () => {
    const policy = { enabled: true, allowAlways: true } as Parameters<
      typeof isToolAllowAlwaysEligible
    >[0];
    expect(isToolAllowAlwaysEligible(policy, 'web_search')).toBe(true);
    expect(isToolAllowAlwaysEligible(policy, 'edit_file')).toBe(false);
    expect(isToolAllowAlwaysEligible(policy, 'create_file')).toBe(false);
  });
});

describe('skill learning guidance', () => {
  const own: GuidedSkill = { learning: 'review', source: 'inline', author: 'user_1' };
  const guide = (overrides: Partial<Parameters<typeof shouldGuideSkill>[0]>, skill = own) =>
    shouldGuideSkill({ req: makeReq(), skill, authoring: true, ...overrides });

  it.each([
    ['a review skill', {}, own],
    ['an automatic skill', {}, { ...own, learning: 'automatic' as const }],
    [
      'an off skill the admin requires review for',
      { req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }) },
      { ...own, learning: 'off' as const },
    ],
  ])("guides the caller's own inline skill: %s", (_name, overrides, skill) => {
    expect(guide(overrides, skill)).toBe(true);
  });

  it.each([
    ['learning is disabled', { req: makeReq({ learning: { enabled: false } }) }, own],
    ['the skill is off', {}, { ...own, learning: 'off' as const }],
    ['the skill has no mode', {}, { ...own, learning: undefined }],
    ['the turn is temporary', { req: makeReq({ temporary: true }) }, own],
    ['a trigger started the run', { req: triggeredReq() }, own],
    ['the prime is for a subagent', { subagent: true }, own],
    ['the agent cannot author skills', { authoring: false }, own],
    ['someone else wrote the skill', {}, { ...own, author: 'user_2' }],
    ['the skill is not inline', {}, { ...own, source: 'github' }],
  ])('does not guide when %s', (_name, overrides, skill) => {
    expect(guide(overrides, skill)).toBe(false);
  });
});
