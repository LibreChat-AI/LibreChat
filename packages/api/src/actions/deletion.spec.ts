import express from 'express';
import request from 'supertest';
import type { ActionDeleteDeps } from './deletion';
import { createActionDeleteHandler } from './deletion';

const listed = 'example---com_action_action-1';

function setup({
  agent = { actions: [listed], tools: [] },
  stored = ['action-1'],
  updateAgent = jest.fn().mockResolvedValue({}),
}: {
  agent?: { actions: string[]; tools: string[] } | null;
  stored?: string[];
  updateAgent?: jest.Mock;
} = {}) {
  const deps = {
    getAgent: jest.fn().mockResolvedValue(agent),
    getActions: jest.fn(async () => stored.map((action_id) => ({ action_id }))),
    deleteAction: jest.fn().mockResolvedValue(true),
    deleteTokens: jest.fn().mockResolvedValue(undefined),
    updateAgent,
  } satisfies ActionDeleteDeps;
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'user-1' } });
    next();
  });
  app.delete('/:agent_id/:action_id', createActionDeleteHandler(deps));
  return { deps, remove: () => request(app).delete('/agent-1/action-1') };
}

describe('createActionDeleteHandler', () => {
  it.each([
    ['both know it', [listed], ['action-1'], 200],
    ['only the agent knows it', [listed], [], 200],
    ['only the database knows it', [], ['action-1'], 200],
    ['neither knows it', [], [], 404],
  ])('when %s it answers with the matching status', async (_label, actions, stored, status) => {
    const { deps, remove } = setup({ agent: { actions, tools: [] }, stored });
    const response = await remove();
    expect(response.status).toBe(status);
    expect(deps.updateAgent).toHaveBeenCalledTimes(actions.length);
    expect(deps.deleteAction).toHaveBeenCalledTimes(stored.length);
  });

  it('answers 404 for an agent that is gone', async () => {
    const { deps, remove } = setup({ agent: null });
    const response = await remove();
    expect(response.status).toBe(404);
    expect(deps.deleteAction).not.toHaveBeenCalled();
  });

  it.each([
    [409, Object.assign(new Error('stale revision'), { statusCode: 409 })],
    [500, new Error('stale revision')],
  ])('answers %s for a failed agent write and hides the error text', async (status, error) => {
    const { deps, remove } = setup({ updateAgent: jest.fn().mockRejectedValue(error) });
    const response = await remove();
    expect(response.status).toBe(status);
    expect(response.text).not.toContain('stale revision');
    expect(deps.deleteAction).not.toHaveBeenCalled();
  });
});
