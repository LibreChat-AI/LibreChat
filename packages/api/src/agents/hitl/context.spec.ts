import express from 'express';
import request from 'supertest';
import { tenantStorage } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createChatResumeContext } from './context';
import { readResumeJob } from '~/schedules/resume';

let jobs: GenerationJobManagerClass;
beforeEach(() => {
  jobs = new GenerationJobManagerClass();
  jobs.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  jobs.initialize();
});
afterEach(async () => jobs.destroy());

function fixture(user: { id: string; tenantId?: string } = { id: 'owner' }) {
  const errors: unknown[] = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { user });
    next();
  });
  app.use(createChatResumeContext({ jobs, onError: (error) => errors.push(error) }));
  app.post(['/resume', '/'], (req, res) => {
    res.json({
      ...req.body,
      approvalSelection: (req as ServerRequest).requestedResumeCodeApprovalMode,
    });
  });
  return { app, errors };
}

it.each(['/resume', '/resume/', '/RESUME'])(
  'cannot restore or claim a Responses job through %s',
  async (path) => {
    await jobs.createJob('response', 'owner', 'conversation', {
      initialMetadata: { endpoint: 'responses', agent_id: 'agent' },
    });
    const original = await jobs.getJob('response');
    const getJob = jest.spyOn(jobs, 'getJob');
    const { app } = fixture();
    await request(app)
      .post(path)
      .send({ conversationId: 'response', endpoint: 'agents', actionId: 'action' })
      .expect(404, { error: 'No paused generation for this conversation' });
    expect(getJob).toHaveBeenCalledTimes(1);
    const after = await jobs.getJob('response');
    expect(after?.createdAt).toBe(original?.createdAt);
    expect(after?.status).toBe(original?.status);
    expect(after?.metadata).toEqual(original?.metadata);
  },
);

it('restores a chat context without changing request or action identity', async () => {
  await jobs.createJob('conversation', 'owner', 'conversation', {
    initialMetadata: { endpoint: 'agents' },
  });
  await jobs.getJobStore().updateJob('conversation', {
    pendingAction: {
      actionId: 'action',
      streamId: 'conversation',
      createdAt: Date.now(),
      payload: { type: 'ask_user_question', question: { question: 'Choose' } },
      resumeContext: {
        endpoint: 'agents',
        codeApprovalMode: 'ask',
        model_parameters: { temperature: 0.3, resumeCodeApprovalMode: 'acceptEdits' },
      },
    },
  });
  const { app } = fixture();
  const result = await request(app)
    .post('/resume')
    .send({
      conversationId: 'conversation',
      actionId: 'action',
      temperature: 1,
      resumeCodeApprovalMode: 'fullAccess',
    })
    .expect(200);
  expect(result.body).toEqual({
    conversationId: 'conversation',
    actionId: 'action',
    endpoint: 'agents',
    temperature: 0.3,
    codeApprovalMode: 'ask',
    approvalSelection: 'fullAccess',
  });
});

it.each([
  ['the owner', undefined, { id: 'owner' }, true],
  ['the owner in the same tenant', 'acme', { id: 'owner', tenantId: 'acme' }, true],
  ['the owner of a run without a tenant', undefined, { id: 'owner', tenantId: 'acme' }, true],
  ['another user', undefined, { id: 'other' }, false],
  ['another tenant', 'acme', { id: 'owner', tenantId: 'other' }, false],
  ['a user without the tenant of the run', 'acme', { id: 'owner' }, false],
])('handles saved context for %s', async (_label, tenantId, user, restored) => {
  const create = () =>
    jobs.createJob('conversation', 'owner', 'conversation', {
      initialMetadata: { endpoint: 'agents' },
    });
  await (tenantId ? tenantStorage.run({ tenantId }, create) : create());
  await jobs.getJobStore().updateJob('conversation', {
    pendingAction: {
      actionId: 'action',
      streamId: 'conversation',
      createdAt: Date.now(),
      payload: { type: 'ask_user_question', question: { question: 'Choose' } },
      resumeContext: { agent_id: 'saved-agent', model_parameters: { temperature: 0.3 } },
    },
  });
  const sent = { conversationId: 'conversation', agent_id: 'sent-agent' };
  const result = await request(fixture(user).app).post('/resume').send(sent).expect(200);
  expect(result.body).toEqual(
    restored ? { ...sent, agent_id: 'saved-agent', temperature: 0.3 } : sent,
  );
});

it('does not read jobs for ordinary turns or absent identity', async () => {
  const getJob = jest.spyOn(jobs, 'getJob');
  const { app } = fixture();
  await request(app).post('/').send({ conversationId: 'conversation' }).expect(200);
  await request(app).post('/resume').send({}).expect(200);
  expect(getJob).not.toHaveBeenCalled();
});

it('stops before reconstruction on an operational read failure without leaking diagnostics', async () => {
  jest.spyOn(jobs, 'getJob').mockRejectedValue(new Error('private storage diagnostic'));
  const { app, errors } = fixture();
  const result = await request(app)
    .post('/resume')
    .send({ conversationId: 'conversation' })
    .expect(503, { error: 'resume_context_unavailable' });
  expect(JSON.stringify(result.body)).not.toContain('private');
  expect(errors).toHaveLength(1);
});

it('reads the paused job once for the whole resume request', async () => {
  await jobs.createJob('chat-convo', 'user-1', 'chat-convo');
  const read = jest.spyOn(jobs, 'getJob');
  let later: unknown;
  const app = express();
  app.use(express.json());
  app.use(createChatResumeContext({ jobs, onError: () => undefined }));
  app.post('/resume', async (req, res) => {
    // A later step of the same request, such as the key a resumed run acts for.
    later = await readResumeJob(req, 'chat-convo', jobs);
    res.json({ ok: true });
  });

  await request(app).post('/resume').send({ conversationId: 'chat-convo' }).expect(200);

  expect(read).toHaveBeenCalledTimes(1);
  expect(later).toMatchObject({ streamId: 'chat-convo' });
});
