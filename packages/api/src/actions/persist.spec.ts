import type { PersistActionDeps, PersistActionParams } from './persist';
import { persistAgentAction } from './persist';

type Refs = { tools: string[]; actions: string[]; updatedAt?: Date };

const previous = { tools: ['old'], actions: ['old_action_abc'] };

const params: PersistActionParams = {
  agentId: 'agent',
  userId: 'user',
  actionId: 'abc',
  isNew: false,
  deleteSignIns: true,
  next: { tools: ['new'], actions: ['new_action_abc'] },
  previous,
  record: { agent_id: 'agent', metadata: { domain: 'https://new.example.test' } },
};

/** An agent and an action held in memory; an agent write applies only where its query matches. */
function store() {
  const agent: Refs = { ...previous, updatedAt: new Date(1) };
  let revision = 1;
  const action = { domain: 'https://old.example.test' };
  const signIns = new Set(['oauth', 'oauth_refresh']);
  const deps: PersistActionDeps<Refs, typeof action> = {
    updateAgent: async (query, data) => {
      if (Object.keys(query).some((key) => key.startsWith('$'))) {
        throw new Error('an update operator is not a filter');
      }
      const stale = query.updatedAt && query.updatedAt.getTime() !== agent.updatedAt?.getTime();
      if (stale || (query.tools && String(query.tools) !== String(agent.tools))) {
        throw new Error('changed');
      }
      const written = { ...Object.assign(agent, data, { updatedAt: new Date(++revision) }) };
      /* Like the real method, which adds its own operators to the object it is given. */
      Object.assign(data, { $push: { versions: written } });
      return written;
    },
    updateAction: async (_query, data) => Object.assign(action, data.metadata),
    deleteAction: async () => undefined,
    deleteTokens: async ({ type }) => signIns.delete(type),
  };
  return { agent, action, signIns, deps };
}

describe('persistAgentAction', () => {
  it('has removed the sign-ins by the time the new target is written', async () => {
    const { agent, action, signIns, deps } = store();
    const write = deps.updateAction;
    let remaining: number | undefined;
    deps.updateAction = async (query, data) => {
      remaining = signIns.size;
      return write(query, data);
    };

    await persistAgentAction(params, deps);

    expect(remaining).toBe(0);
    expect(agent).toMatchObject(params.next);
    expect(action).toEqual(params.record.metadata);
  });

  it('signs nobody out when the agent update is refused', async () => {
    const { signIns, deps } = store();
    deps.updateAgent = async () => {
      throw new Error('changed');
    };

    await expect(persistAgentAction(params, deps)).rejects.toThrow('changed');

    expect(signIns.size).toBe(2);
  });

  it('restores the agent when the action write fails', async () => {
    const { agent, deps } = store();
    deps.updateAction = async () => {
      throw new Error('db down');
    };

    await expect(persistAgentAction(params, deps)).rejects.toThrow('db down');

    expect(agent).toMatchObject(previous);
  });

  it('keeps a change someone else made while the action write was failing', async () => {
    const { agent, deps } = store();
    deps.updateAction = async () => {
      agent.tools = ['theirs'];
      throw new Error('db down');
    };

    await expect(persistAgentAction(params, deps)).rejects.toThrow('db down');

    expect(agent.tools).toEqual(['theirs']);
  });

  it('keeps a later save that wrote the same references', async () => {
    const { agent, deps } = store();
    deps.updateAction = async () => {
      await deps.updateAgent(
        { id: 'agent' },
        { ...params.next },
        {
          updatingUserId: 'other',
          forceVersion: true,
          preserveMCPAccess: true,
        },
      );
      throw new Error('db down');
    };

    await expect(persistAgentAction(params, deps)).rejects.toThrow('db down');

    expect(agent).toMatchObject(params.next);
  });

  it('writes no new target when the sign-ins cannot be removed', async () => {
    const { agent, action, deps } = store();
    deps.deleteTokens = async () => {
      throw new Error('db down');
    };

    await expect(persistAgentAction(params, deps)).rejects.toThrow('db down');

    expect(agent).toMatchObject(previous);
    expect(action.domain).toBe('https://old.example.test');
  });
});
