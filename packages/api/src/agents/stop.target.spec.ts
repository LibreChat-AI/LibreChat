import {
  cancelledStart,
  deriveNewConversationId,
  isValidClientRequestId,
  resolveAbortTarget,
} from './stop';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { CHILD_THREAD_READ_ONLY_ERROR } from './guard';

describe('chat abort target selection', () => {
  const user = { id: 'user-1' };
  const clientRequestId = 'req-1';
  const streamId = deriveNewConversationId(user.id, clientRequestId);
  let jobs: GenerationJobManagerClass;

  beforeEach(() => {
    jobs = new GenerationJobManagerClass();
    jobs.initialize();
  });
  afterEach(() => jobs.destroy());

  const resolve = (body: unknown, protocol: 1 | 2 = 2) =>
    resolveAbortTarget({ user, body, protocol }, jobs);

  it('derives the deterministic RFC 4122 v5 conversation id and validates clientRequestId', () => {
    const id = deriveNewConversationId('user-1', 'req-abc_1');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveNewConversationId('user-1', 'req-abc_1')).toBe(id);
    expect(deriveNewConversationId('user-1', 'req-abc_2')).not.toBe(id);
    expect(isValidClientRequestId('req-abc_1:2')).toBe(true);
    expect(isValidClientRequestId('')).toBe(false);
    expect(isValidClientRequestId('has spaces')).toBe(false);
  });

  it.each([1, 2] as const)(
    'checks the request id before the generation epoch on v%i',
    async (protocol) => {
      const headers = { 'x-librechat-generation-protocol': String(protocol) };
      for (const invalid of ['', 'bad id', 'a'.repeat(129), 42]) {
        await expect(
          resolve({ streamId, clientRequestId: invalid, generationCreatedAt: -1 }, protocol),
        ).resolves.toEqual({
          kind: 'response',
          status: 400,
          headers,
          body: { code: 'INVALID_ABORT_TARGET', generationProtocolVersion: protocol },
        });
      }
      await expect(
        resolve({ clientRequestId, generationCreatedAt: -1 }, protocol),
      ).resolves.toMatchObject({
        status: 400,
        headers,
        body: { code: 'INVALID_GENERATION_IDENTITY', generationProtocolVersion: protocol },
      });
      expect(
        (await jobs.claimGeneration(user.id, clientRequestId, streamId, streamId)).claimed,
      ).toBe(true);
    },
  );

  it('prefers concrete ids, then a request id, and only scans for an explicit new chat', async () => {
    await jobs.createJob('saved', user.id, 'saved');
    await expect(resolve({})).resolves.toMatchObject({ jobStreamId: null, job: null });
    await expect(resolve({ abortKey: 'new:key' })).resolves.toMatchObject({
      jobStreamId: null,
      job: null,
    });
    await expect(resolve({ conversationId: 'new' })).resolves.toMatchObject({
      jobStreamId: 'saved',
    });
    await expect(
      resolve({ streamId: 'missing', conversationId: 'saved', clientRequestId }),
    ).resolves.toMatchObject({ jobStreamId: 'missing', job: null });
    await expect(
      resolve({ streamId: 'new', abortKey: 'saved:key', clientRequestId }),
    ).resolves.toMatchObject({ jobStreamId: 'saved' });
    await jobs.createJob(streamId, user.id, streamId);
    await expect(resolve({ streamId: 'new', clientRequestId })).resolves.toMatchObject({
      jobStreamId: streamId,
      job: { status: 'running' },
    });
    await expect(resolve({ streamId: 'new' })).resolves.toMatchObject({
      status: 409,
      body: { code: 'AMBIGUOUS_ACTIVE_RUN', generationProtocolVersion: 2 },
    });
  });

  it.each([1, 2] as const)(
    'fences the request and refuses only a new start on v%i',
    async (protocol) => {
      await jobs.createJob('saved', user.id, 'saved');
      await expect(resolve({ conversationId: 'new', clientRequestId }, protocol)).resolves.toEqual({
        kind: 'response',
        status: 200,
        headers: { 'x-librechat-generation-protocol': String(protocol) },
        body: { success: true, fenced: true, generationProtocolVersion: protocol },
      });
      const retry = await jobs.claimGeneration(
        user.id,
        clientRequestId,
        streamId,
        streamId,
        protocol,
      );
      expect(retry.claimed).toBe(false);
      expect(cancelledStart(true, retry.existing!)).toEqual({
        status: 409,
        body: { code: 'GENERATION_CANCELLED', error: 'Generation was cancelled before starting.' },
      });
      expect(cancelledStart(false, retry.existing!)).toBeUndefined();
      expect((await jobs.getJob('saved'))?.status).toBe('running');
    },
  );

  it.each([1, 2] as const)(
    'reports a cleaned up run according to protocol v%i',
    async (protocol) => {
      const args = [user.id, clientRequestId, streamId, streamId, protocol] as const;
      const claim = await jobs.claimGeneration(...args);
      const job = await jobs.createJob(streamId, user.id, streamId, {
        idempotencyClientRequestId: clientRequestId,
        idempotencyClaimToken: claim.existing!.claimToken,
        initialMetadata: { generationProtocolVersion: protocol },
      });
      await jobs.completeJob(streamId, undefined, job.createdAt);
      const retry = await jobs.claimGeneration(...args);
      expect(cancelledStart(true, retry.existing!)).toBeUndefined();
      await expect(resolve({ clientRequestId }, protocol)).resolves.toEqual({
        kind: 'response',
        status: 200,
        headers: { 'x-librechat-generation-protocol': String(protocol) },
        body:
          protocol === 1
            ? { success: true, aborted: streamId, generationProtocolVersion: 1 }
            : {
                success: false,
                settled: true,
                code: 'RUN_ALREADY_SETTLED',
                streamId,
                generationProtocolVersion: 2,
              },
      });
    },
  );

  it.each([1, 2] as const)(
    'preserves Retry-After for an unfenceable legacy claim on v%i',
    async (protocol) => {
      await jobs
        .getJobStore()
        .claimIdempotencyKey(
          `{${user.id}:${clientRequestId}}`,
          { streamId, conversationId: streamId, claimedAt: Date.now() },
          1200,
        );
      await expect(resolve({ clientRequestId }, protocol)).resolves.toEqual({
        kind: 'response',
        status: 409,
        headers: { 'Retry-After': '1', 'x-librechat-generation-protocol': String(protocol) },
        body: { code: 'STOP_IN_PROGRESS', generationProtocolVersion: protocol },
      });
    },
  );

  it('refuses mismatched claim coordinates without selecting another job', async () => {
    await jobs.claimGeneration(user.id, clientRequestId, 'other', 'other');
    await expect(resolve({ clientRequestId })).resolves.toMatchObject({
      status: 404,
      body: { error: 'Job not found', streamId, generationProtocolVersion: 2 },
    });
  });

  it('refuses another owner before inspecting the child job', async () => {
    await jobs.createJob(streamId, 'another', streamId, {
      initialMetadata: { subagentTaskId: 'child' },
    });
    await expect(resolve({ clientRequestId })).resolves.toMatchObject({
      status: 403,
      body: { error: 'Unauthorized', generationProtocolVersion: 2 },
    });
  });

  it('keeps the protocol header but leaves the child refusal body unchanged', async () => {
    await jobs.createJob(streamId, user.id, streamId, {
      initialMetadata: { subagentTaskId: 'child' },
    });
    await expect(resolve({ clientRequestId })).resolves.toEqual({
      kind: 'response',
      status: 409,
      headers: { 'x-librechat-generation-protocol': '2' },
      body: { code: 'CHILD_THREAD_READ_ONLY', error: CHILD_THREAD_READ_ONLY_ERROR },
    });
  });
});
