import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryFailure } from '../triggers/engine';
import type { ResponseRefusalDependencies } from './refusal';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createResponseRefusal, refusalError } from './refusal';
import { RESPONSE_WORKER_TOKEN_EXPIRED } from './worker';

const failure = (status?: number, code = 'its_code'): AgentTriggerDeliveryFailure => ({
  code,
  status,
  message: 'internal text',
  certainty: 'definite',
  retryable: false,
  attemptedAt: new Date(0),
});

const now = new Date(0);
const record: StoredResponseRecord = {
  userId: 'user',
  tenantId: 'tenant',
  responseId: 'resp_refused',
  requestKey: 'key',
  fingerprint: 'request',
  agentId: 'agent',
  requestJSON: '{}',
  conversationId: 'conversation',
  parentMessageId: 'root',
  status: 'queued',
  revision: 0,
  createdAt: now,
  updatedAt: now,
};

describe('refusalError', () => {
  it.each([
    [400, 'its_code', 'invalid_request', 'its_code'],
    [403, 'its_code', 'invalid_request', 'its_code'],
    [404, 'its_code', 'not_found', 'its_code'],
    [429, 'its_code', 'too_many_requests', 'its_code'],
    [401, 'invalid_response_worker', 'invalid_request', 'response_authority_changed'],
    [401, RESPONSE_WORKER_TOKEN_EXPIRED, 'server_error', 'execution_failed'],
    [503, 'its_code', 'server_error', 'execution_failed'],
    [undefined, 'its_code', 'server_error', 'execution_failed'],
  ])('answers %s %s as %s %s', (status, given, type, code) => {
    const error = refusalError(failure(status, given));
    expect(error).toEqual({ type, code, message: expect.any(String) });
    expect(error.message).not.toContain('internal text');
  });
});

describe('createResponseRefusal', () => {
  let jobs: GenerationJobManagerClass;
  beforeEach(() => {
    jobs = new GenerationJobManagerClass();
    jobs.configure({
      jobStore: new InMemoryJobStore(),
      eventTransport: new InMemoryEventTransport(),
    });
    jobs.initialize();
  });
  afterEach(() => jobs.destroy());

  function setup(outcome: 'stopped' | 'pending' = 'stopped') {
    const retire = jest.fn<
      ReturnType<ResponseRefusalDependencies['retire']>,
      Parameters<ResponseRefusalDependencies['retire']>
    >(async () => outcome);
    const release = jest.fn(async () => {});
    const onError = jest.fn();
    return {
      retire,
      release,
      onError,
      refuse: createResponseRefusal({ jobs, retire, release, onError }),
    };
  }

  const resume = {
    actionId: 'action',
    previousProviderExecutionId: 'first',
    intentId: 'intent',
    providerExecutionId: 'second',
    fingerprint: 'decision',
    decisionJSON: '{}',
    resolutionJSON: '{}',
    state: 'reserved' as const,
    reservedAt: 0,
  };

  it('leaves a resumed run that did start to settle its own response', async () => {
    const f = setup();
    await jobs.createJob(record.responseId, record.userId, record.conversationId);
    await jobs.getJobStore().updateJob(record.responseId, { providerExecutionStartedId: 'second' });

    await f.refuse({ ...record, resume }, failure(503));

    expect(f.retire).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });

  it('keeps a response its owner already stopped cancelled', async () => {
    const f = setup();
    await f.refuse({ ...record, cancellationRequestedAt: 1 }, failure(401));
    expect(f.retire.mock.calls[0][3]).toBeUndefined();
    expect(f.release).toHaveBeenCalledWith('user', 'resp_refused');
  });

  it('reports a paused run that cannot be ended without its job', async () => {
    const f = setup('pending');
    await f.refuse({ ...record, resume }, failure(401));
    expect(f.retire.mock.calls[0][3]).toMatchObject({ code: 'response_authority_changed' });
    expect(f.onError).toHaveBeenCalledTimes(1);
  });
});
