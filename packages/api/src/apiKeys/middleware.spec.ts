import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { EModelEndpoint, PermissionBits, ResourceType } from 'librechat-data-provider';
import { createCheckAgentTriggerAccess, createCheckRemoteAgentAccess } from './middleware';

describe('createCheckRemoteAgentAccess', () => {
  it('hands the settled external id of the owner to every permission lookup', async () => {
    const getEffectivePermissions = jest.fn(async () => PermissionBits.VIEW);
    const checkAccess = createCheckRemoteAgentAccess({
      getAgent: jest.fn(async () => ({ _id: new Types.ObjectId() })),
      getEffectivePermissions,
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'owner', role: 'USER', idOnTheSource: null } });
      next();
    });
    app.post('/chat', checkAccess, (_req, res) => {
      res.status(204).send();
    });

    await request(app).post('/chat').send({ model: 'agent-1' }).expect(204);

    for (const resourceType of [ResourceType.AGENT, ResourceType.REMOTE_AGENT]) {
      expect(getEffectivePermissions).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'owner',
          role: 'USER',
          idOnTheSource: null,
          resourceType,
        }),
      );
    }
  });

  it('preserves model-based authorization for existing remote agent routes', async () => {
    const getAgent = jest.fn(async () => ({ _id: new Types.ObjectId() }));
    const checkAccess = createCheckRemoteAgentAccess({
      getAgent,
      getEffectivePermissions: jest.fn(async () => PermissionBits.VIEW),
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: new Types.ObjectId().toString(), role: 'USER' } });
      next();
    });
    app.post('/chat', checkAccess, (_req, res) => {
      res.status(204).send();
    });

    const response = await request(app).post('/chat').send({ model: 'agent-1' });

    expect(response.status).toBe(204);
    expect(getAgent).toHaveBeenCalledWith({ id: 'agent-1' });
  });
});

describe('createCheckAgentTriggerAccess', () => {
  it('authorizes the actual event target instead of a top-level model field', async () => {
    const getAgent = jest.fn(async () => ({ _id: new Types.ObjectId() }));
    const getEffectivePermissions = jest.fn(async () => PermissionBits.VIEW);
    const checkAccess = createCheckAgentTriggerAccess({ getAgent, getEffectivePermissions });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: new Types.ObjectId().toString(), role: 'USER' } });
      next();
    });
    app.post('/events', checkAccess, (_req, res) => {
      res.status(204).send();
    });

    const response = await request(app)
      .post('/events')
      .send({
        model: 'decoy-agent',
        target: { agentId: 'target-agent' },
      });

    expect(response.status).toBe(204);
    expect(getAgent).toHaveBeenCalledWith({ id: 'target-agent' });
    expect(getAgent).not.toHaveBeenCalledWith({ id: 'decoy-agent' });
  });

  it('does not fall back to model when the event target is absent', async () => {
    const getAgent = jest.fn(async () => ({ _id: new Types.ObjectId() }));
    const checkAccess = createCheckAgentTriggerAccess({
      getAgent,
      getEffectivePermissions: jest.fn(async () => PermissionBits.VIEW),
    });
    const app = express();
    app.use(express.json());
    app.post('/events', checkAccess, (_req, res) => {
      res.status(204).send();
    });

    const response = await request(app).post('/events').send({ model: 'decoy-agent' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('missing_model');
    expect(getAgent).not.toHaveBeenCalled();
  });
});

describe('enforced model specs', () => {
  const setup = (enforce: boolean) => {
    const getAgent = jest.fn(async ({ id }: { id: string }) =>
      id === 'agent-missing' ? null : { _id: new Types.ObjectId() },
    );
    const deps = { getAgent, getEffectivePermissions: jest.fn(async () => PermissionBits.VIEW) };
    const list = [
      {
        name: 'offered',
        label: 'Offered',
        preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent-offered' },
      },
    ];
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        user: { id: 'owner', role: 'USER', idOnTheSource: null },
        config: { modelSpecs: { enforce, list } },
      });
      next();
    });
    app.post('/run', createCheckRemoteAgentAccess(deps), (_req, res) => {
      res.sendStatus(204);
    });
    app.post('/event', createCheckAgentTriggerAccess(deps), (_req, res) => {
      res.sendStatus(204);
    });
    const send = async (agentId: string) => {
      const answers = await Promise.all([
        request(app).post('/run').send({ model: agentId }),
        request(app).post('/event').send({ target: { agentId } }),
      ]);
      return answers.map(({ status, body }) => ({ status, body }));
    };
    return { getAgent, send };
  };

  it('admit the agent that a spec names', async () => {
    const { send } = setup(true);
    expect(await send('agent-offered')).toEqual([
      { status: 204, body: {} },
      { status: 204, body: {} },
    ]);
  });

  it('answer for any other agent as for one that does not exist, without looking it up', async () => {
    const { getAgent, send } = setup(true);
    const refused = await send('agent-other');
    expect(getAgent).not.toHaveBeenCalled();
    const missing = JSON.stringify(await setup(false).send('agent-missing'));
    expect(JSON.stringify(refused)).toBe(missing.replaceAll('agent-missing', 'agent-other'));
    expect(refused.map(({ status }) => status)).toEqual([404, 404]);
  });

  it('change nothing while they are not enforced', async () => {
    const { getAgent, send } = setup(false);
    expect((await send('agent-other')).map(({ status }) => status)).toEqual([204, 204]);
    expect(getAgent).toHaveBeenCalledTimes(2);
  });
});
