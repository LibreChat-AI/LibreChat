import type { HookCallback } from '@librechat/agents';
import type { SkillLearningDeps, SkillLearningTarget } from './learning';
import type { ServerRequest } from '~/types';
import { authorizeSkillWrite, resolveSkillLearningRun } from './learning';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { isToolAllowAlwaysEligible } from '~/agents/hitl/allow';

type Input = Parameters<HookCallback<'PreToolUse'>>[0];

const AGENT = { id: 'agent_a', skillAuthoringAvailable: true };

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

  it('asks before a model write to a review skill, offering approve and reject only', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([reviewSkill]),
    });
    const output = await run!.hook(true)(
      call('skills/style/SKILL.md'),
      new AbortController().signal,
    );
    expect(output.decision).toBe('ask');
    expect(output.allowedDecisions).toEqual(['approve', 'reject']);
  });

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
