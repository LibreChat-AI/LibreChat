import { ErrorTypes } from 'librechat-data-provider';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryFailure } from '../triggers/engine';
import type { ResponseRefusalDependencies } from './refusal';
import { createResponseRefusal, refusalError } from './refusal';
import { SubmissionRefusedError } from '../hooks/refusal';
import { RESPONSE_WORKER_TOKEN_EXPIRED } from './worker';
import { FileInputError } from '../remote/documentUrl';
import { backgroundFailure } from './runtime';
import { SdkAgentRuntimeError } from '../sdk';
import { A2ARunError } from '../a2a/errors';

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
    [503, 'START_EXPIRED', 'server_error', 'not_started_in_time'],
    [undefined, 'its_code', 'server_error', 'execution_failed'],
  ])('answers %s %s as %s %s', (status, given, type, code) => {
    const error = refusalError(failure(status, given));
    expect(error).toEqual({ type, code, message: expect.any(String) });
    expect(error.message).not.toContain('internal text');
  });
});

describe('createResponseRefusal', () => {
  it.each(['stopped', 'pending'] as const)('frees the run slot when it is %s', async (outcome) => {
    const retire = jest.fn<
      ReturnType<ResponseRefusalDependencies['retire']>,
      Parameters<ResponseRefusalDependencies['retire']>
    >(async () => outcome);
    const release = jest.fn(async () => {});
    const onError = jest.fn();

    await createResponseRefusal({ retire, release, onError })(record, failure(403));

    expect(retire.mock.calls[0][3]).toMatchObject({ record, error: { code: 'its_code' } });
    expect(release).toHaveBeenCalledWith('user', 'resp_refused');
    expect(onError).toHaveBeenCalledTimes(outcome === 'pending' ? 1 : 0);
  });
});

describe('backgroundFailure', () => {
  it.each([
    [new A2ARunError(ErrorTypes.A2A_TOO_LARGE), 'invalid_request', ErrorTypes.A2A_TOO_LARGE],
    [new A2ARunError(ErrorTypes.A2A_UNAVAILABLE), 'server_error', ErrorTypes.A2A_UNAVAILABLE],
    [new SdkAgentRuntimeError('sdk_runtime_forbidden'), 'invalid_request', 'sdk_runtime_forbidden'],
    [
      new SdkAgentRuntimeError('sdk_runtime_unavailable'),
      'server_error',
      'sdk_runtime_unavailable',
    ],
    [
      new SubmissionRefusedError({
        code: ErrorTypes.PLUGIN_REFUSED,
        plugin: 'Guard',
        message: 'Refused.',
      }),
      'invalid_request',
      ErrorTypes.PLUGIN_REFUSED,
    ],
  ])('keeps the typed failure code (%s -> %s %s)', (error, type, code) => {
    expect(backgroundFailure(error, error.message)).toEqual({
      type,
      code,
      message: error.message,
    });
  });

  it('gives a resumed run one code for a file that is gone or not theirs, without its name', () => {
    const error = new FileInputError('File not found.', 404);
    expect(backgroundFailure(error, 'table.csv', true)).toEqual({
      type: 'invalid_request',
      code: ErrorTypes.FILE_UNAVAILABLE,
      message: 'A file this answer needs is no longer available.',
    });
    expect(backgroundFailure(error, error.message)).toMatchObject({ code: 'execution_failed' });
  });

  it('keeps other refusals of a file as they were', () => {
    const error = new FileInputError('The PDF is locked.');
    const failure = backgroundFailure(error, error.message, true);
    expect(failure).toMatchObject({ code: 'execution_failed' });
  });
});
