import { Types } from 'mongoose';
import type { HookCallback } from '@librechat/agents';
import type { SkillLearningDeps, SkillLearningTarget, GuidedSkill } from './learning';
import type { ServerRequest } from '~/types';
import { authorizeSkillWrite, resolveSkillLearningRun, shouldGuideSkill } from './learning';
import { resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { isToolAllowAlwaysEligible } from '~/agents/hitl/allow';
import { captureChatTurnOrigin } from '~/agents/chat/origin';
import { allowSkillUse } from '~/skills/learning.helper';

type Input = Parameters<HookCallback<'PreToolUse'>>[0];

const AGENT = {
  skillScope: { ids: [], selectedByAgent: false },
  id: 'agent_a',
  skillAuthoringAvailable: true,
  accessibleSkillIds: ['skill_1'],
};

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
    checkSkillUse: allowSkillUse,
    findSkillsByName: async () => rows,
    canEditSkill: async () => editable,
  };
}

function call(path: string, id = 'call_1', toolName = 'edit_file'): Input {
  const toolInput =
    toolName === 'create_file'
      ? { path, content: '# Skill\n\nInstructions.\n', overwrite: true, title: 'Create skill' }
      : { path, old_text: 'One.', new_text: 'Two.', title: 'Update skill' };
  return { toolName, toolInput, toolUseId: id } as unknown as Input;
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
        checkSkillUse: allowSkillUse,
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
      deps: {
        ...makeDeps([
          { _id: 'skill_off', learning: 'off', source: 'inline' },
          { _id: 'skill_other', author: 'user_2', learning: 'review', source: 'inline' },
        ]),
        checkSkillUse: () => ({
          ...allowSkillUse({}),
          accept: async (skill) => skill._id === 'skill_off',
        }),
      },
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

describe('pre-review refusals before asking', () => {
  const signal = new AbortController().signal;
  const editInput = (overrides: Record<string, unknown> = {}): Input =>
    ({
      toolName: 'edit_file',
      toolUseId: 'call_pre',
      executingAgentId: AGENT.id,
      toolInput: {
        path: 'skills/style/SKILL.md',
        old_text: 'One.',
        new_text: 'Two.',
        title: 'Update instruction',
        ...overrides,
      },
    }) as unknown as Input;

  it('refuses a review-mode SKILL.md edit missing a title before asking', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([{ ...reviewSkill, author: 'user_1' }]),
    });
    const output = await run!.hook(true)(editInput({ title: undefined }), signal);
    expect(output.decision).toBe('deny');
    expect(output.reason).toContain('Provide a short title');
  });

  it('refuses a review-mode edit when the caller lacks edit right on a known skill', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: makeDeps([{ ...reviewSkill, author: 'user_2' }], false),
    });
    const output = await run!.hook(true)(editInput(), signal);
    expect(output.decision).toBe('deny');
    expect(output.reason).toContain('Insufficient permissions');
  });

  it('refuses a review-mode edit on a known read-only GitHub skill before asking', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: makeDeps([{ _id: 'skill_1', learning: 'review', source: 'github', author: 'user_1' }]),
    });
    const output = await run!.hook(true)(editInput(), signal);
    expect(output.decision).toBe('deny');
    expect(output.reason).toContain('read-only');
  });

  it('refuses a create_file with broken YAML header or skill name mismatch before asking', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: makeDeps([]),
    });
    const broken = await run!.hook(true)(
      {
        toolName: 'create_file',
        toolUseId: 'call_bad_yaml',
        executingAgentId: AGENT.id,
        toolInput: {
          path: 'skills/fresh/SKILL.md',
          content: '---\nname: fresh\ndescription: [unclosed\n---\nBody',
        },
      } as unknown as Input,
      signal,
    );
    expect(broken.decision).toBe('deny');

    const mismatch = await run!.hook(true)(
      {
        toolName: 'create_file',
        toolUseId: 'call_mismatch',
        executingAgentId: AGENT.id,
        toolInput: {
          path: 'skills/fresh/SKILL.md',
          content: '---\nname: other\ndescription: Wrong name\n---\nBody',
        },
      } as unknown as Input,
      signal,
    );
    expect(mismatch.decision).toBe('deny');
    expect(mismatch.reason).toContain('must match path skill name');
  });

  it('does not leak a private skill of another user outside scope via a lazy subagent', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [
        { id: 'primary', lazySubagentConfigs: [{ id: 'lazy', skillAuthoringAvailable: true }] },
      ],
      deps: makeDeps(
        [{ _id: 'skill_secret', learning: 'review', source: 'github', author: 'user_2' }],
        false,
      ),
    });
    const output = await run!.hook(true)(
      {
        ...editInput({ path: 'skills/secret/SKILL.md' }),
        executingAgentId: 'lazy',
      } as unknown as Input,
      signal,
    );
    expect(output.reason ?? '').not.toContain('read-only');
    expect(output.reason ?? '').not.toContain('Insufficient permissions');
  });

  it('refuses create_file without CREATE right before asking under requireReviewForModelEdits', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: { ...makeDeps([]), canCreateSkill: async () => false },
    });
    const output = await run!.hook(true)(
      {
        toolName: 'create_file',
        toolUseId: 'call_no_create',
        executingAgentId: AGENT.id,
        toolInput: {
          path: 'skills/fresh/SKILL.md',
          content: '---\nname: fresh\ndescription: New skill\n---\nBody',
        },
      } as unknown as Input,
      signal,
    );
    expect(output.decision).toBe('deny');
    expect(output.reason).toContain('Insufficient permissions to create skills');
  });

  it('treats a switched-off skill like a missing one during learning', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: {
        ...makeDeps([], false),
        checkSkillUse: () => ({ ...allowSkillUse({}), accept: async () => false }),
        findSkillsByName: async (name) => (name === 'house' ? [reviewSkill] : []),
      },
    });
    const check = run!.hook(true);
    expect(await check(editInput({ path: 'skills/house/SKILL.md' }), signal)).toEqual(
      await check(editInput({ path: 'skills/missing/SKILL.md' }), signal),
    );
  });

  it('refuses read-only deployment skill and bundled files on read-only skills before asking', async () => {
    const deploymentId = '0123456789abcdef01234567';
    const deploymentRun = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [
        {
          ...AGENT,
          skillScope: { ids: [new Types.ObjectId(deploymentId)], selectedByAgent: false },
        },
      ],
      deps: {
        ...makeDeps([]),
        getDeploymentSkillIdByName: (name) => (name === 'house' ? deploymentId : undefined),
      },
    });
    const deploymentOut = await deploymentRun!.hook(true)(
      editInput({ path: 'skills/house/SKILL.md' }),
      signal,
    );
    expect(deploymentOut.decision).toBe('deny');
    expect(deploymentOut.reason).toContain('read-only');

    const githubFileRun = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: makeDeps([{ _id: 'skill_1', learning: 'review', source: 'github', author: 'user_1' }]),
    });
    const githubFileOut = await githubFileRun!.hook(true)(
      editInput({ path: 'skills/style/references/guide.md', title: undefined }),
      signal,
    );
    expect(githubFileOut.decision).toBe('deny');
    expect(githubFileOut.reason).toContain('read-only');
  });

  it('refuses edit_file preview with header error, skill name mismatch, or oversized body before asking', async () => {
    const snapshot = {
      _id: 'skill_1',
      name: 'style',
      description: 'Keep description',
      body: '---\nname: style\ndescription: Keep description\n---\n\nOne.\n',
      alwaysApply: false,
    };
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: {
        ...makeDeps([{ ...reviewSkill, author: 'user_1' }]),
        getSkillById: async () => snapshot,
      },
    });
    const hook = run!.hook(true);

    const badHeader = await hook(
      editInput({ old_text: 'description: Keep description', new_text: 'description: [unclosed' }),
      signal,
    );
    expect(badHeader.decision).toBe('deny');

    const mismatch = await hook(
      editInput({ old_text: 'name: style', new_text: 'name: renamed' }),
      signal,
    );
    expect(mismatch.decision).toBe('deny');
    expect(mismatch.reason).toContain('must match path skill name');

    const oversized = await hook(
      editInput({ old_text: 'One.', new_text: 'x'.repeat(100_005) }),
      signal,
    );
    expect(oversized.decision).toBe('deny');
    expect(oversized.reason).toContain('100000');
  });

  it('refuses when history is not configured and skips title requirement for bundled files and off skills', async () => {
    const noHistory = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: { ...makeDeps([{ ...reviewSkill, author: 'user_1' }]), historyConfigured: false },
    });
    const historyOut = await noHistory!.hook(true)(editInput(), signal);
    expect(historyOut.decision).toBe('deny');
    expect(historyOut.reason).toContain('Skill history is not configured');

    const withHistory = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([{ ...reviewSkill, author: 'user_1' }]),
    });
    const bundledOut = await withHistory!.hook(true)(
      editInput({ path: 'skills/style/references/guide.md', title: undefined }),
      signal,
    );
    expect(bundledOut.decision).toBe('ask');

    const offSkill = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: makeDeps([{ _id: 'skill_1', learning: 'off', source: 'inline', author: 'user_1' }]),
    });
    expect(await offSkill!.hook(true)(editInput({ title: undefined }), signal)).toEqual({});
  });

  it('allows same-batch create plus edit to ask when CREATE is allowed, and denies identically without leaking private skills when CREATE is absent', async () => {
    const canCreate = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: { ...makeDeps([]), canCreateSkill: async () => true },
    });
    const batchEdit = await canCreate!.hook(true)(
      editInput({ path: 'skills/fresh/SKILL.md' }),
      signal,
    );
    expect(batchEdit.decision).toBe('ask');

    const noCreate = resolveSkillLearningRun({
      req: makeReq({ learning: { enabled: true, requireReviewForModelEdits: true } }),
      agents: [AGENT],
      deps: {
        checkSkillUse: () => ({ ...allowSkillUse({}), accept: async () => false }),
        findSkillsByName: async (name) =>
          name === 'private-other'
            ? [{ _id: 'skill_other', learning: 'review', source: 'github', author: 'user_2' }]
            : [],
        canEditSkill: async () => false,
        canCreateSkill: async () => false,
      },
    });
    const missing = await noCreate!.hook(true)(
      editInput({ path: 'skills/missing/SKILL.md' }),
      signal,
    );
    const priv = await noCreate!.hook(true)(
      editInput({ path: 'skills/private-other/SKILL.md' }),
      signal,
    );
    expect(missing.decision).toBe('deny');
    expect(priv.decision).toBe('deny');
    expect(priv.reason).toBe('Skill "private-other" not found or not accessible');
    expect(missing.reason).toBe('Skill "missing" not found or not accessible');
  });

  it('skips body-snapshot preview when another editable skill with learning off shares the name', async () => {
    const getSkillById = jest.fn(async () => ({
      _id: 'skill_shared',
      name: 'style',
      description: 'Shared',
      body: '---\nname: style\ndescription: Shared\n---\n\n# Shared\n',
    }));
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [{ ...AGENT, accessibleSkillIds: ['skill_shared'] }],
      deps: {
        checkSkillUse: allowSkillUse,
        findSkillsByName: async () => [
          { _id: 'skill_own', learning: 'off', source: 'inline', author: 'user_1' },
          { _id: 'skill_shared', learning: 'review', source: 'inline', author: 'user_2' },
        ],
        canEditSkill: async () => true,
        getSkillById,
      },
    });
    const out = await run!.hook(true)(
      editInput({ old_text: '# Shared', new_text: '---\nname: wrong\n---' }),
      signal,
    );
    expect(out.decision).toBe('ask');
    expect(getSkillById).not.toHaveBeenCalled();
  });

  it('does not falsely deny create_file with already-exists for an unattributed subagent when only another user owns a same-name editable skill', async () => {
    const run = resolveSkillLearningRun({
      req: makeReq(),
      agents: [AGENT],
      deps: {
        checkSkillUse: allowSkillUse,
        findSkillsByName: async () => [
          { _id: 'skill_other', learning: 'review', source: 'inline', author: 'user_2' },
        ],
        canEditSkill: async () => true,
      },
    });
    const out = await run!.hook(true)(
      {
        toolName: 'create_file',
        toolInput: {
          path: 'skills/shared-name/SKILL.md',
          content: '# Fresh skill\n\nInstructions.\n',
        },
        toolUseId: 'call_subagent_create',
        executingAgentId: 'lazy_subagent',
      } as unknown as Input,
      signal,
    );
    expect(out.decision).toBe('ask');
  });
});
