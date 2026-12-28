import { Run, executeHooks } from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { HookRegistry } from '@librechat/agents';
import type { ServerRequest } from '~/types';
import { authorizeSkillWrite, resolveSkillLearningRun } from '~/skills/learning';
import { learningUse } from '~/skills/learning.helper';
import { createRun } from '~/agents/run';

/**
 * A model write to a skill in `review` pauses through the run's real `PreToolUse` fold, offers
 * only approve and reject, and is admitted by the handler exactly for the reviewed call. Graph
 * construction and the hooks are the real ones; only the SDK's `Run.create` is observed.
 */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

type RunConfig = {
  hooks?: HookRegistry;
  humanInTheLoop?: { enabled: boolean };
};

const agent = {
  id: 'agent_1',
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'gpt-4o',
  tools: [] as string[],
  model_parameters: { model: 'gpt-4o' },
  maxContextTokens: 100_000,
  toolContextMap: {},
  skillAuthoringAvailable: true,
  skillScope: { ids: ['skill_1'], selectedByAgent: true },
  accessibleSkillIds: ['skill_1'],
};

const skill = { _id: 'skill_1', learning: 'review' as const, source: 'inline' };

function makeReq(toolApproval?: TToolApprovalPolicy): ServerRequest {
  return {
    user: { id: 'user_1' },
    body: {},
    config: {
      endpoints: { agents: { toolApproval, skills: { learning: { enabled: true } } } },
    },
  } as unknown as ServerRequest;
}

describe('createRun with skill learning', () => {
  let create: jest.SpyInstance;

  beforeEach(() => {
    create = jest
      .spyOn(Run, 'create')
      .mockResolvedValue({ processStream: jest.fn().mockResolvedValue(undefined) } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  async function build(req: ServerRequest, hitlCapable = true) {
    const skillLearning = resolveSkillLearningRun({
      req,
      agents: [agent],
      deps: {
        checkSkillUse: learningUse,
        findSkillsByName: async () => [skill],
        canEditSkill: async () => true,
      },
    });
    await createRun({
      agents: [agent],
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
      hitlCapable,
      skillLearning,
      appConfig: req.config,
    } as never);
    return create.mock.calls[0][0] as RunConfig;
  }

  async function decide(config: RunConfig, toolUseId: string) {
    return executeHooks({
      registry: config.hooks!,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: 'edit_file',
        toolInput: {
          path: 'skills/style/SKILL.md',
          old_text: 'One.',
          new_text: 'Two.',
          title: 'Refine style',
        },
        toolUseId,
        executingAgentId: 'agent_1',
      },
      matchQuery: 'edit_file',
    });
  }

  it('pauses a review skill edit in a chat with no toolApproval block', async () => {
    const req = makeReq();
    const config = await build(req);
    expect(config.humanInTheLoop?.enabled).toBe(true);
    const result = await decide(config, 'call_1');
    expect(result.decision).toBe('ask');
    expect(result.allowedDecisions).toEqual(['approve', 'reject']);

    expect(authorizeSkillWrite({ req, toolCallId: 'call_1', name: 'style', skill }).ok).toBe(true);
    expect(authorizeSkillWrite({ req, toolCallId: 'call_2', name: 'style', skill }).ok).toBe(false);
  });

  it('refuses the write when the endpoint switched approvals off', async () => {
    const req = makeReq({ enabled: false });
    const config = await build(req);
    if (config.hooks) {
      const result = await decide(config, 'call_1');
      expect(result.decision).not.toBe('allow');
    }
    expect(authorizeSkillWrite({ req, toolCallId: 'call_1', name: 'style', skill }).ok).toBe(false);
  });
});
