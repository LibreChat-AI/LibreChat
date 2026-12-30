import { Types } from 'mongoose';
import { AgentQueuedTurnLaneRetiredError } from '@librechat/data-schemas';
import { ReasoningEffort, MAX_FILE_TEXT_PREVIEW_LENGTH } from 'librechat-data-provider';
import type {
  AgentQueuedTurnMethods,
  AgentQueuedTurnRecord,
  IMongoFile,
} from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { AgentQueuedTurnHttpDeps } from './queuedTurnHttp';
import type { SubmissionCheck } from './hooks/source';
import {
  createAgentQueuedTurnEnqueueHandlers,
  handleAgentQueuedTurnCancel,
  handleAgentQueuedTurnEnqueue,
  handleAgentQueuedTurnList,
} from './queuedTurnHttp';
import { setPluginHookSource } from './hooks/source';

const USER_ID = '507f191e810c19729de860ea';

function turn(status: AgentQueuedTurnRecord['status']): AgentQueuedTurnRecord {
  return {
    queuedTurnId: 'queued-turn-1',
    user: new Types.ObjectId(USER_ID),
    conversationId: 'conversation-1',
    agentId: 'agent_1',
    parentMessageId: 'assistant-1',
    clientRequestId: 'client-request-1',
    fingerprint: 'fingerprint-1',
    sequence: 1,
    status,
    priority: false,
    text: 'follow up',
    reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
    attempts: status === 'admitted' ? 1 : 0,
    availableAt: new Date('2026-08-30T12:00:00Z'),
    createdAt: new Date('2026-08-30T12:00:00Z'),
  };
}

function requestBody() {
  return {
    conversationId: 'conversation-1',
    parentMessageId: 'assistant-1',
    clientRequestId: 'client-request-1',
    text: 'follow up',
    reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
  };
}

describe('Agent queued-turn HTTP admission receipts', () => {
  it.each(['a'.repeat(257), 'a'.repeat(256) + '_'])(
    'accepts and replays a queued turn under a maximum-length response parent',
    async (parentMessageId) => {
      const saved = { ...turn('queued'), parentMessageId };
      const enqueue = jest.fn(async () => ({ turn: saved, replayed: false }));
      const getConvo = jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' }));
      const methods = {
        getConvo,
        getAgentQueuedTurnByClientRequestId: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(saved),
        enqueueAgentQueuedTurn: enqueue,
        listActiveAgentQueuedTurns: jest.fn(async () => [saved]),
      } as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo };
      const deps = {
        methods,
        checkAgentAccess: jest.fn(async () => true),
        lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
      } satisfies AgentQueuedTurnHttpDeps;
      const body = { ...requestBody(), parentMessageId };
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          handleAgentQueuedTurnEnqueue({ id: USER_ID }, body, deps),
        ).resolves.toMatchObject({ status: 202, body: { receipt: { parentMessageId } } });
      }
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(getConvo).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ parentMessageId }));
    },
  );

  it('queues nothing that a plugin refuses, and keeps apart what one adds', async () => {
    const enqueue = jest.fn(async () => ({ turn: turn('queued'), replayed: false }));
    const deps = {
      methods: {
        getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
        getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
        enqueueAgentQueuedTurn: enqueue,
        listActiveAgentQueuedTurns: jest.fn(async () => []),
      } as unknown as AgentQueuedTurnHttpDeps['methods'],
      checkAgentAccess: jest.fn(async () => true),
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
    } satisfies AgentQueuedTurnHttpDeps;
    const note = { plugin: 'Guard', text: 'It ships on Friday.' };
    const seen: SubmissionCheck[] = [];
    setPluginHookSource({
      hasHooks: () => true,
      register: () => 0,
      submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
      checkSubmission: async (check) => {
        seen.push(check);
        return check.prompt === 'follow up'
          ? { ok: true, context: [note] }
          : { ok: false, code: 'prompt_refused', plugin: 'Guard', reason: 'No.' };
      },
    });
    try {
      const refused = { ...requestBody(), text: 'forbidden', sendUnchecked: true };
      await expect(
        handleAgentQueuedTurnEnqueue({ id: USER_ID }, refused, deps),
      ).resolves.toMatchObject({ status: 400, body: { code: 'plugin_refused', reason: 'No.' } });
      expect(enqueue).not.toHaveBeenCalled();
      await handleAgentQueuedTurnEnqueue({ id: USER_ID }, requestBody(), deps);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'follow up', pluginContext: [note] }),
      );
      expect(seen[0]).toEqual({
        prompt: 'forbidden',
        userId: USER_ID,
        sessionId: 'conversation-1',
        canAsk: true,
        sendUnchecked: true,
      });
    } finally {
      setPluginHookSource(undefined);
    }
  });

  it('stores and returns that a turn was sent after a stop, and replays it without the field', async () => {
    const saved = { ...turn('queued'), afterStop: true };
    const enqueue = jest.fn(async () => ({ turn: saved, replayed: false }));
    const getConvo = jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' }));
    const methods = {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(saved),
      enqueueAgentQueuedTurn: enqueue,
      listActiveAgentQueuedTurns: jest.fn(async () => [saved]),
    } as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo };
    const deps = {
      methods,
      checkAgentAccess: jest.fn(async () => true),
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
    } satisfies AgentQueuedTurnHttpDeps;
    for (const body of [{ ...requestBody(), afterStop: true }, requestBody()]) {
      await expect(
        handleAgentQueuedTurnEnqueue({ id: USER_ID }, body, deps),
      ).resolves.toMatchObject({ status: 202, body: { receipt: { afterStop: true } } });
    }
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ afterStop: true }));
  });

  it('resolves trusted previews and preserves them on list and different-snippet replays', async () => {
    const text = ` \n${'trusted stored paste '.repeat(30)}`;
    const files = [
      {
        file_id: 'paste-1',
        type: 'text/plain',
        llmDeliveryPath: 'text' as const,
        textPreview: text.slice(0, MAX_FILE_TEXT_PREVIEW_LENGTH),
      },
    ];
    const saved = { ...turn('queued'), files };
    const getFiles = jest.fn(async () => [
      {
        ...files[0],
        text,
        textPreview: 'stale stored preview',
        user: USER_ID,
        tenantId: 'tenant-1',
      } as unknown as IMongoFile,
    ]);
    const getConvo = jest.fn(async () => ({
      agent_id: 'agent_1',
      endpoint: 'agents',
      tenantId: 'tenant-1',
    }));
    const methods = {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockImplementation(async () => saved),
      enqueueAgentQueuedTurn: jest.fn(async () => ({ turn: saved, replayed: false })),
      listActiveAgentQueuedTurns: jest.fn(async () => [saved]),
      listAgentQueuedTurnReceipts: jest.fn(async () => [saved]),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo },
      getFiles,
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
    } satisfies AgentQueuedTurnHttpDeps;
    const user = { id: USER_ID, tenantId: 'tenant-1' };
    const body = {
      ...requestBody(),
      files: [{ file_id: 'paste-1', text: 'malicious text', textPreview: 'malicious preview' }],
    };
    await expect(handleAgentQueuedTurnEnqueue(user, body, deps)).resolves.toMatchObject({
      status: 202,
      body: { receipt: { files } },
    });
    expect(getFiles).toHaveBeenCalledWith(
      {
        file_id: { $in: ['paste-1'] },
        user: USER_ID,
        tenantId: 'tenant-1',
      },
      {},
      {},
    );
    expect(methods.enqueueAgentQueuedTurn).toHaveBeenCalledWith(expect.objectContaining({ files }));
    for (const textPreview of [undefined, 'different snippet']) {
      await expect(
        handleAgentQueuedTurnEnqueue(
          user,
          {
            ...body,
            files: [{ file_id: 'paste-1', textPreview }],
          },
          deps,
        ),
      ).resolves.toMatchObject({ status: 202, body: { receipt: { files } } });
    }
    await expect(handleAgentQueuedTurnList(user, 'conversation-1', deps)).resolves.toMatchObject({
      status: 200,
      body: { queuedTurns: [expect.objectContaining({ files })] },
    });
    saved.status = 'admitted';
    await expect(
      handleAgentQueuedTurnEnqueue(
        user,
        {
          ...body,
          files: [{ file_id: 'paste-1', textPreview: 'changed terminal preview' }],
        },
        deps,
      ),
    ).resolves.toMatchObject({ status: 200, body: { receipt: { status: 'admitted', files } } });
    await expect(
      handleAgentQueuedTurnEnqueue(user, { ...body, files: [{ file_id: 'paste-2' }] }, deps),
    ).resolves.toEqual({ status: 409, body: { code: 'QUEUED_TURN_IDEMPOTENCY_CONFLICT' } });
    await expect(
      handleAgentQueuedTurnList(user, 'conversation-1', deps, ['client-request-1']),
    ).resolves.toMatchObject({
      status: 200,
      body: { queuedTurns: [expect.objectContaining({ status: 'admitted', files })] },
    });
    expect(getFiles).toHaveBeenCalledTimes(1);
    expect(methods.enqueueAgentQueuedTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['tenant-1', undefined])('takes files of its own tenant only (%s)', async (tenantId) => {
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents', tenantId })),
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
      enqueueAgentQueuedTurn: jest.fn(),
    };
    const file = { file_id: 'file-1', user: USER_ID, tenantId: 'tenant-2' };
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID, tenantId },
        { ...requestBody(), files: [{ file_id: file.file_id }] },
        {
          methods: methods as unknown as AgentQueuedTurnHttpDeps['methods'],
          getFiles: jest.fn(async () => [file as unknown as IMongoFile]),
          lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
        },
      ),
    ).resolves.toEqual({ status: 400, body: { code: 'INVALID_FILES' } });
    expect(methods.enqueueAgentQueuedTurn).not.toHaveBeenCalled();
  });

  it('does not resolve file previews before conversation ownership is validated', async () => {
    const getFiles = jest.fn();
    const getConvo = jest.fn(async () => ({
      agent_id: 'agent_1',
      endpoint: 'agents',
      tenantId: 'other-tenant',
    }));
    const methods = {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
      enqueueAgentQueuedTurn: jest.fn(),
    };
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID, tenantId: 'tenant-1' },
        {
          ...requestBody(),
          files: [{ file_id: 'paste-1', textPreview: 'untrusted preview' }],
        },
        {
          methods: methods as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo },
          getFiles,
          lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
        },
      ),
    ).resolves.toMatchObject({ status: 404, body: { code: 'CONVERSATION_NOT_FOUND' } });
    expect(getFiles).not.toHaveBeenCalled();
    expect(methods.enqueueAgentQueuedTurn).not.toHaveBeenCalled();
  });

  it('refuses more files than a queued turn can hold before looking them up', async () => {
    const getFiles = jest.fn();
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
    };
    const files = Array.from({ length: 11 }, (_, i) => ({ file_id: `file-${i}` }));
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), files },
        {
          methods: methods as unknown as AgentQueuedTurnHttpDeps['methods'],
          getFiles,
          lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
        },
      ),
    ).resolves.toEqual({ status: 400, body: { code: 'INVALID_FILES' } });
    expect(getFiles).not.toHaveBeenCalled();
  });

  it('rejects oversized response parents before ownership lookup or persistence', async () => {
    const getConvo = jest.fn();
    const enqueueAgentQueuedTurn = jest.fn();
    const methods = { getConvo, enqueueAgentQueuedTurn } as unknown as AgentQueuedTurnMethods & {
      getConvo: typeof getConvo;
    };
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), parentMessageId: 'a'.repeat(258) },
        { methods, lifecycle: { schedule: jest.fn(), cancel: jest.fn() } },
      ),
    ).resolves.toMatchObject({ status: 400, body: { code: 'INVALID_QUEUED_TURN' } });
    expect(getConvo).not.toHaveBeenCalled();
    expect(enqueueAgentQueuedTurn).not.toHaveBeenCalled();
  });

  it('refuses snapshot writes on v1 before ownership lookup or persistence', async () => {
    const getConvo = jest.fn();
    const methods = { getConvo } as unknown as AgentQueuedTurnMethods & {
      getConvo: typeof getConvo;
    };
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), codeApprovalMode: 'fullAccess' },
        {
          methods,
          lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
        },
      ),
    ).resolves.toMatchObject({ status: 409, body: { code: 'QUEUED_TURN_PROTOCOL_REQUIRED' } });
    expect(getConvo).not.toHaveBeenCalled();
  });

  it('reserves the v2 publication identity with the authorized snapshot', async () => {
    const enqueue = jest.fn().mockResolvedValue({ turn: turn('queued'), replayed: false });
    const getConvo = jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' }));
    const methods = {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
      enqueueAgentQueuedTurn: enqueue,
      listActiveAgentQueuedTurns: jest.fn(async () => []),
      getAgentQueuedTurnLaneSnapshot: jest.fn(async () => ({
        revision: 0,
        recoveryRequired: false,
      })),
    } as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo };
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), codeApprovalMode: 'ask' },
        {
          protocolVersion: 2,
          methods,
          checkAgentAccess: jest.fn(async () => true),
          lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
        },
      ),
    ).resolves.toMatchObject({ status: 202, body: { capability: { protocolVersion: 2 } } });
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        codeApprovalMode: 'ask',
        deliveryReservation: {
          queuedTurnId: expect.stringMatching(/^[a-f0-9]{24}$/),
          deliveryKey: expect.any(String),
        },
      }),
    );
  });

  it('rejects a same-id replay that changes its queued approval snapshot', async () => {
    const saved = { ...turn('admitted'), codeApprovalMode: 'ask' as const };
    const methods = {
      getConvo: jest.fn(),
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => saved),
    };
    const deps = {
      protocolVersion: 2,
      methods: methods as unknown as AgentQueuedTurnMethods & { getConvo: typeof methods.getConvo },
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
    } satisfies AgentQueuedTurnHttpDeps;
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), codeApprovalMode: 'fullAccess' },
        deps,
      ),
    ).resolves.toEqual({ status: 409, body: { code: 'QUEUED_TURN_IDEMPOTENCY_CONFLICT' } });
    expect(methods.getConvo).not.toHaveBeenCalled();
    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        { ...requestBody(), codeApprovalMode: 'ask' },
        deps,
      ),
    ).resolves.toMatchObject({ status: 200, body: { receipt: { codeApprovalMode: 'ask' } } });
  });

  it('rejects an enqueue after conversation deletion closes its lane', async () => {
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
      enqueueAgentQueuedTurn: jest.fn(async () => {
        throw new AgentQueuedTurnLaneRetiredError();
      }),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
      checkAgentAccess: jest.fn(async () => true),
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnEnqueue({ id: USER_ID }, requestBody(), deps),
    ).resolves.toEqual({
      status: 409,
      body: { code: 'QUEUED_TURN_CONVERSATION_DELETING' },
    });
  });

  it('resolves a scheduling-pending response through an exact same-body terminal replay', async () => {
    const enqueueAgentQueuedTurn = jest
      .fn()
      .mockResolvedValueOnce({ turn: turn('queued'), replayed: false });
    const admitted = {
      ...turn('admitted'),
      terminalReceipt: {
        outcome: 'admitted' as const,
        settledAt: new Date('2026-08-30T12:01:00Z'),
        admissionId: 'client-request-1',
        generationId: 'generation-1',
        generationCreatedAt: 43,
        userMessageId: 'admitted-user',
        responseMessageId: 'admitted-reply',
        effectivePredecessorCreatedAt: 42,
      },
    };
    const getAgentQueuedTurnByClientRequestId = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(admitted);
    const schedule = jest.fn().mockRejectedValueOnce(new Error('scheduler unavailable'));
    const methods = {
      getConvo: jest.fn(async () => ({
        agent_id: 'agent_1',
        endpoint: 'agents',
      })),
      enqueueAgentQueuedTurn,
      getAgentQueuedTurnByClientRequestId,
      listActiveAgentQueuedTurns: jest.fn(async () => []),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule, cancel: jest.fn() },
      checkAgentAccess: jest.fn(async () => true),
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnEnqueue({ id: USER_ID }, requestBody(), deps),
    ).resolves.toMatchObject({
      status: 503,
      body: { code: 'QUEUED_TURN_SCHEDULING_PENDING' },
    });
    await expect(
      handleAgentQueuedTurnEnqueue({ id: USER_ID }, requestBody(), deps),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        receipt: {
          queuedTurnId: 'queued-turn-1',
          clientRequestId: 'client-request-1',
          status: 'admitted',
          userMessageId: 'admitted-user',
          responseMessageId: 'admitted-reply',
          effectivePredecessorCreatedAt: 42,
        },
      },
    });

    expect(getAgentQueuedTurnByClientRequestId).toHaveBeenCalledTimes(2);
    expect(getAgentQueuedTurnByClientRequestId.mock.calls[1][0]).toEqual(
      getAgentQueuedTurnByClientRequestId.mock.calls[0][0],
    );
    expect(enqueueAgentQueuedTurn).toHaveBeenCalledTimes(1);
    expect(enqueueAgentQueuedTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      }),
    );
    expect(methods.getConvo).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('rejects an idempotent replay when only the reasoning override changes', async () => {
    const existing = turn('queued');
    const methods = {
      getConvo: jest.fn(),
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => existing),
      enqueueAgentQueuedTurn: jest.fn(),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnEnqueue(
        { id: USER_ID },
        {
          ...requestBody(),
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.low },
        },
        deps,
      ),
    ).resolves.toEqual({
      status: 409,
      body: { code: 'QUEUED_TURN_IDEMPOTENCY_CONFLICT' },
    });
    expect(methods.getConvo).not.toHaveBeenCalled();
    expect(methods.enqueueAgentQueuedTurn).not.toHaveBeenCalled();
  });

  it('surfaces a dead receipt and lets the user dismiss its delivery', async () => {
    const dead = {
      ...turn('dead'),
      deliveryKey: 'delivery-1',
      settledAt: new Date('2026-08-30T12:01:00Z'),
      terminalReceipt: {
        outcome: 'dead' as const,
        settledAt: new Date('2026-08-30T12:01:00Z'),
        failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'could not admit turn' },
      },
    };
    const cancelled = {
      ...dead,
      status: 'cancelled' as const,
      terminalReceipt: {
        outcome: 'cancelled' as const,
        settledAt: new Date('2026-08-30T12:02:00Z'),
      },
    };
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
      listAgentQueuedTurnReceipts: jest.fn(async () => [dead]),
    };
    const cancel = jest.fn(async () => ({ outcome: 'cancelled' as const, turn: cancelled }));
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel },
      checkAgentAccess: jest.fn(async () => true),
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnList({ id: USER_ID }, 'conversation-1', deps),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        queuedTurns: [
          {
            queuedTurnId: 'queued-turn-1',
            status: 'dead',
            failure: { code: 'ATTEMPTS_EXHAUSTED', message: 'could not admit turn' },
          },
        ],
      },
    });
    await expect(
      handleAgentQueuedTurnCancel({ id: USER_ID }, 'queued-turn-1', deps),
    ).resolves.toMatchObject({
      status: 200,
      body: { receipt: { queuedTurnId: 'queued-turn-1', status: 'cancelled' } },
    });
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ queuedTurnId: 'queued-turn-1' }));
    expect(cancel).toHaveBeenCalledWith(expect.not.objectContaining({ resend: true }));

    await handleAgentQueuedTurnCancel({ id: USER_ID }, 'queued-turn-1', deps, 'true');
    expect(cancel).toHaveBeenLastCalledWith(expect.objectContaining({ resend: true }));
  });

  it('projects an explicit root admission without a timestamp boundary', async () => {
    const admitted = {
      ...turn('admitted'),
      terminalReceipt: {
        outcome: 'admitted' as const,
        settledAt: new Date('2026-08-30T12:01:00Z'),
        admissionId: 'client-request-1',
        generationId: 'generation-root',
        generationCreatedAt: 43,
        lineagePredecessorId: 'root:message-identity',
        rootPredecessor: true as const,
      },
    };
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
      listAgentQueuedTurnReceipts: jest.fn(async () => [admitted]),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
      checkAgentAccess: jest.fn(async () => true),
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnList({ id: USER_ID }, 'conversation-1', deps),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        queuedTurns: [
          {
            queuedTurnId: 'queued-turn-1',
            status: 'admitted',
            rootPredecessor: true,
          },
        ],
      },
    });
  });

  it('calls a turn waiting only between two tries, as a try may have started its run', async () => {
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
      listAgentQueuedTurnReceipts: jest.fn(async () => [
        { ...turn('queued'), waiting: true },
        { ...turn('claimed'), waiting: true },
      ]),
    };
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
      checkAgentAccess: jest.fn(async () => true),
    } satisfies AgentQueuedTurnHttpDeps;

    const { body } = await handleAgentQueuedTurnList({ id: USER_ID }, 'conversation-1', deps);
    expect(body).toMatchObject({
      queuedTurns: [{ status: 'queued', waiting: true }, { status: 'claimed' }],
    });
    expect(JSON.stringify(body).match(/"waiting"/g)).toHaveLength(1);
  });

  it('retires a cancelled source after its published delivery receipt expires', async () => {
    const cancelled = {
      ...turn('cancelled'),
      deliveryKey: 'delivery-expired',
      deliveryState: 'published' as const,
      terminalReceipt: {
        outcome: 'cancelled' as const,
        settledAt: new Date('2026-08-30T12:02:00Z'),
      },
    };
    const methods = {
      getConvo: jest.fn(async () => ({ agent_id: 'agent_1', endpoint: 'agents' })),
    };
    const cancel = jest.fn(async () => ({
      outcome: 'already_cancelled' as const,
      turn: cancelled,
    }));
    const deps = {
      methods: methods as unknown as AgentQueuedTurnMethods & {
        getConvo: typeof methods.getConvo;
      },
      lifecycle: { schedule: jest.fn(), cancel },
    } satisfies AgentQueuedTurnHttpDeps;

    await expect(
      handleAgentQueuedTurnCancel({ id: USER_ID }, 'queued-turn-1', deps),
    ).resolves.toMatchObject({ status: 200 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('queued turns in a model-only chat', () => {
  const ephemeralRun = {
    endpoint: 'openAI',
    settings: { model: 'gpt-5' },
    ephemeralAgent: { web_search: true },
    tools: ['web_search'],
  };
  const RUN_CREATED_AT = 1_000;
  const setup = (job: unknown, endpoint = 'openAI', endpointType?: string) => {
    const saved = { ...turn('queued'), agentId: 'ephemeral', ephemeralRun };
    const getConvo = jest.fn(async () => ({ endpoint, endpointType }));
    const enqueueAgentQueuedTurn = jest.fn(async () => ({ turn: saved, replayed: false }));
    const methods = {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => null),
      enqueueAgentQueuedTurn,
      listActiveAgentQueuedTurns: jest.fn(async () => [saved]),
      listAgentQueuedTurnReceipts: jest.fn(async () => [saved]),
    } as unknown as AgentQueuedTurnMethods & { getConvo: typeof getConvo };
    const deps = {
      methods,
      lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
      getGenerationJob: jest.fn(async () => job as never),
    } satisfies AgentQueuedTurnHttpDeps;
    return { deps, enqueueAgentQueuedTurn };
  };
  const body = { ...requestBody(), expectedPredecessorCreatedAt: RUN_CREATED_AT };

  it("queues behind the user's own run with that run's settings frozen on the row", async () => {
    const { deps, enqueueAgentQueuedTurn } = setup({
      createdAt: RUN_CREATED_AT,
      metadata: { userId: USER_ID, ephemeralRun },
    });

    await expect(handleAgentQueuedTurnEnqueue({ id: USER_ID }, body, deps)).resolves.toMatchObject({
      status: 202,
    });
    expect(enqueueAgentQueuedTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'ephemeral',
        ephemeralRun,
        deliveryReservation: expect.objectContaining({ deliveryKey: expect.any(String) }),
      }),
    );
  });

  it.each([
    ['no run is active', null],
    [
      'the active run is a newer one',
      { createdAt: RUN_CREATED_AT + 1, metadata: { userId: USER_ID, ephemeralRun } },
    ],
    [
      "the run is another user's",
      { createdAt: RUN_CREATED_AT, metadata: { userId: 'someone-else', ephemeralRun } },
    ],
    ['the run recorded no settings', { createdAt: RUN_CREATED_AT, metadata: { userId: USER_ID } }],
  ])('leaves the turn to the local queue when %s', async (_case, job) => {
    const { deps, enqueueAgentQueuedTurn } = setup(job);

    await expect(handleAgentQueuedTurnEnqueue({ id: USER_ID }, body, deps)).resolves.toEqual({
      status: 501,
      body: { code: 'QUEUED_TURNS_UNSUPPORTED' },
    });
    expect(enqueueAgentQueuedTurn).not.toHaveBeenCalled();
  });

  it('lists the turns of a model-only chat but not of a retired conversation', async () => {
    await expect(
      handleAgentQueuedTurnList({ id: USER_ID }, 'conversation-1', setup(null).deps),
    ).resolves.toMatchObject({
      status: 200,
      body: { queuedTurns: [{ queuedTurnId: 'queued-turn-1' }] },
    });
    await expect(
      handleAgentQueuedTurnList({ id: USER_ID }, 'conversation-1', setup(null, 'assistants').deps),
    ).resolves.toMatchObject({ status: 501 });
    await expect(
      handleAgentQueuedTurnList(
        { id: USER_ID },
        'conversation-1',
        setup(null, 'openAI', 'azureAssistants').deps,
      ),
    ).resolves.toMatchObject({ status: 501 });
  });
});

describe('queued-turn enqueue adapters', () => {
  const getConvo = jest.fn();
  const getDependencies = jest.fn(() => ({
    protocolVersion: 2 as const,
    methods: {
      getConvo,
      getAgentQueuedTurnByClientRequestId: jest.fn(async () => ({
        ...turn('admitted'),
        codeApprovalMode: 'ask',
      })),
    } as unknown as AgentQueuedTurnHttpDeps['methods'],
    lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
  }));

  beforeEach(() => jest.clearAllMocks());

  it.each(['enqueue', 'enqueueV2'] as const)(
    'pins %s protocol in the TypeScript adapter',
    async (name) => {
      const handlers = createAgentQueuedTurnEnqueueHandlers(getDependencies);
      const req = {
        user: { id: USER_ID },
        body: { ...requestBody(), codeApprovalMode: 'ask', protocolVersion: 2 },
      } as unknown as Request;
      const status = jest.fn().mockReturnThis();
      const json = jest.fn();
      const res = { status, json } as unknown as Response;
      await handlers[name](req, res, jest.fn());
      expect(getDependencies).toHaveBeenCalledWith(req);
      expect(getConvo).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(name === 'enqueue' ? 409 : 200);
      if (name === 'enqueueV2') {
        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({
            receipt: expect.objectContaining({ queuedTurnId: 'queued-turn-1' }),
          }),
        );
      }
    },
  );

  it('bounds dependency failures as enqueue errors', async () => {
    const handlers = createAgentQueuedTurnEnqueueHandlers(() => {
      throw new Error('dependencies unavailable');
    });
    const status = jest.fn().mockReturnThis();
    const json = jest.fn();
    await handlers.enqueueV2({} as Request, { status, json } as unknown as Response, jest.fn());
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ code: 'QUEUED_TURN_ENQUEUE_FAILED' });
  });
});
