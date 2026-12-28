import { tenantStorage } from '@librechat/data-schemas';
import {
  completeMCPAuthorizationWithTokenWaiters,
  createMCPCredentialsChanging,
  createMCPOAuthCredentialsChanging,
  finalizeMCPAuthorizationMutation,
  persistMCPAuthorizationTransaction,
} from './authorization';

const scope = { userId: 'user-1', serverName: 'server-1' };

describe('createMCPOAuthCredentialsChanging', () => {
  it('prepares the durable intent before publication and clears it after a retried generation update', async () => {
    const manager = { clearCatalogRecoveryState: jest.fn() };
    const persistPublicationRetry = jest.fn().mockResolvedValue('intent-v1');
    const clearPublicationRetry = jest.fn().mockResolvedValue(undefined);
    const invalidateRecoveryGeneration = jest
      .fn()
      .mockRejectedValueOnce(new Error('transient store failure'))
      .mockResolvedValueOnce('generation-v2');
    const changing = createMCPOAuthCredentialsChanging(manager, {
      invalidateRecoveryGeneration,
      persistPublicationRetry,
      clearPublicationRetry,
      retryDelaysMs: [0, 0],
      attemptTimeoutMs: 1000,
    });

    const publish = await changing(scope);
    expect(persistPublicationRetry).toHaveBeenCalledWith(scope);
    expect(invalidateRecoveryGeneration).not.toHaveBeenCalled();
    expect(clearPublicationRetry).not.toHaveBeenCalled();
    expect(manager.clearCatalogRecoveryState).not.toHaveBeenCalled();

    await expect(publish()).resolves.toBe('generation-v2');
    expect(invalidateRecoveryGeneration.mock.calls).toEqual([[scope], [scope]]);
    expect(persistPublicationRetry).toHaveBeenCalledTimes(1);
    expect(clearPublicationRetry).toHaveBeenCalledWith(scope, 'intent-v1');
    expect(manager.clearCatalogRecoveryState).toHaveBeenCalledWith(scope.userId, scope.serverName);
    expect(invalidateRecoveryGeneration.mock.invocationCallOrder[1]).toBeLessThan(
      clearPublicationRetry.mock.invocationCallOrder[0],
    );
  });
});

describe('createMCPCredentialsChanging', () => {
  const publication = () => ({
    invalidateRecoveryGeneration: jest.fn().mockResolvedValue('generation-v2'),
    persistPublicationRetry: jest.fn().mockResolvedValue('intent-v1'),
    clearPublicationRetry: jest.fn().mockResolvedValue(undefined),
  });

  it("follows the retry settings of the sign-in's person when the change begins", async () => {
    const deps = publication();
    deps.invalidateRecoveryGeneration.mockRejectedValueOnce(new Error('transient store failure'));
    const manager = { clearCatalogRecoveryState: jest.fn() };
    const catalogRecovery = { authorizationFenceRetryMs: [0, 0], authorizationFenceTimeoutMs: 750 };
    const getAppConfig = jest.fn().mockResolvedValue({ mcpSettings: { catalogRecovery } });
    const changing = createMCPCredentialsChanging({
      ...deps,
      getAppConfig,
      getManager: () => manager,
    });
    expect(getAppConfig).not.toHaveBeenCalled();

    const publish = await tenantStorage.run({ tenantId: 'tenant-a' }, () => changing(scope));
    expect(getAppConfig).toHaveBeenCalledWith({ tenantId: 'tenant-a', userId: 'user-1' });
    expect(deps.persistPublicationRetry).toHaveBeenCalledWith(scope);
    await expect(publish()).resolves.toBe('generation-v2');
    expect(deps.invalidateRecoveryGeneration).toHaveBeenCalledTimes(2);
    expect(manager.clearCatalogRecoveryState).toHaveBeenCalledWith(scope.userId, scope.serverName);
  });

  it('works before there is a manager, and changes nothing when the settings cannot be read', async () => {
    const deps = publication();
    const getAppConfig = jest.fn().mockResolvedValue({});
    const changing = createMCPCredentialsChanging({
      ...deps,
      getAppConfig,
      getManager: () => null,
    });
    await expect((await changing(scope))()).resolves.toBe('generation-v2');
    getAppConfig.mockRejectedValue(new Error('down'));
    await expect(changing(scope)).rejects.toThrow('down');
    expect(deps.persistPublicationRetry).toHaveBeenCalledTimes(1);
  });
});

describe('completeMCPAuthorizationWithTokenWaiters', () => {
  it('removes stale results and wakes pending waiters only after guarded completion', async () => {
    const tokens = { access_token: 'fresh' };
    const completeAuthorization = jest.fn().mockResolvedValue(undefined);
    const flowManager = {
      getFlowState: jest.fn(async (flowId: string) =>
        flowId === 'pending'
          ? { type: 'mcp_get_tokens', status: 'PENDING', createdAt: 123, metadata: {} }
          : { type: 'mcp_get_tokens', status: 'COMPLETED' },
      ),
      deleteFlow: jest.fn().mockResolvedValue(undefined),
      settleFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
    };

    await completeMCPAuthorizationWithTokenWaiters(
      { flowIds: ['pending', 'stale', 'pending'], tokens, completeAuthorization },
      { flowManager },
    );

    expect(flowManager.deleteFlow).toHaveBeenCalledWith('stale', 'mcp_get_tokens');
    expect(flowManager.settleFlowIfCurrent).toHaveBeenCalledWith(
      'pending',
      'mcp_get_tokens',
      123,
      '',
      tokens,
    );
    expect(completeAuthorization.mock.invocationCallOrder[0]).toBeLessThan(
      flowManager.settleFlowIfCurrent.mock.invocationCallOrder[0],
    );
  });

  it('does not expose tokens when guarded authorization completion fails', async () => {
    const error = new Error('cancelled');
    const flowManager = {
      getFlowState: jest
        .fn()
        .mockResolvedValue({ type: 'mcp_get_tokens', status: 'PENDING', createdAt: 123 }),
      deleteFlow: jest.fn(),
      settleFlowIfCurrent: jest.fn(),
    };

    await expect(
      completeMCPAuthorizationWithTokenWaiters(
        {
          flowIds: ['pending'],
          tokens: { access_token: 'rolled-back' },
          completeAuthorization: jest.fn().mockRejectedValue(error),
        },
        { flowManager },
      ),
    ).rejects.toBe(error);

    expect(flowManager.settleFlowIfCurrent).not.toHaveBeenCalled();
  });

  it('does not commit authorization when stale token-flow cleanup is unavailable', async () => {
    const error = new Error('flow store unavailable');
    const completeAuthorization = jest.fn();
    const onTokenFlowError = jest.fn();
    const flowManager = {
      getFlowState: jest.fn().mockRejectedValue(error),
      deleteFlow: jest.fn(),
      settleFlowIfCurrent: jest.fn(),
    };

    await expect(
      completeMCPAuthorizationWithTokenWaiters(
        { flowIds: ['token-flow'], tokens: { access_token: 'fresh' }, completeAuthorization },
        { flowManager, onTokenFlowError },
      ),
    ).rejects.toBe(error);

    expect(onTokenFlowError).toHaveBeenCalledWith('prepare', error);
    expect(completeAuthorization).not.toHaveBeenCalled();
  });
});

describe('persistMCPAuthorizationTransaction', () => {
  it('keeps validation, publication, OAuth settlement, and token-waiter settlement in one boundary', async () => {
    const tokens = { access_token: 'fresh' };
    const persistTokens = jest.fn(async (_tokens, onStoreCommitted) => {
      await onStoreCommitted(tokens);
      return tokens;
    });
    const completeAuthorization = jest.fn().mockResolvedValue(undefined);
    const invalidateRecoveryGeneration = jest.fn().mockResolvedValue(undefined);
    const ensureServerActive = jest.fn().mockResolvedValue(true);
    const persistPublicationRetry = jest.fn().mockResolvedValue('prepared-v1');
    const clearPublicationRetry = jest.fn().mockResolvedValue(undefined);
    const flowManager = {
      getFlowState: jest.fn().mockResolvedValue(null),
      deleteFlow: jest.fn().mockResolvedValue(true),
      settleFlowIfCurrent: jest.fn(),
    };

    await expect(
      persistMCPAuthorizationTransaction(
        {
          scope,
          flowIds: ['token-flow'],
          tokens,
          completeAuthorization,
          persistTokens,
        },
        {
          ensureServerActive,
          inactiveServerError: () => new Error('deleted'),
          invalidateRecoveryGeneration,
          persistPublicationRetry,
          clearPublicationRetry,
          flowManager,
          retryDelaysMs: [0],
        },
      ),
    ).resolves.toBe(tokens);

    expect(persistPublicationRetry.mock.invocationCallOrder[0]).toBeLessThan(
      persistTokens.mock.invocationCallOrder[0],
    );
    expect(ensureServerActive.mock.invocationCallOrder[0]).toBeLessThan(
      invalidateRecoveryGeneration.mock.invocationCallOrder[0],
    );
    expect(invalidateRecoveryGeneration.mock.invocationCallOrder[0]).toBeLessThan(
      completeAuthorization.mock.invocationCallOrder[0],
    );
  });

  it('hands the published generation to the OAuth completion and pending token waiters', async () => {
    const tokens = { access_token: 'fresh' };
    const persistTokens = jest.fn(async (_tokens, onStoreCommitted) => {
      await onStoreCommitted(tokens);
      return tokens;
    });
    const completeAuthorization = jest.fn().mockResolvedValue(undefined);
    const flowManager = {
      getFlowState: jest.fn().mockResolvedValue({
        type: 'mcp_get_tokens',
        status: 'PENDING',
        createdAt: 123,
        metadata: {},
      }),
      deleteFlow: jest.fn(),
      settleFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
    };

    const transactionResult = await persistMCPAuthorizationTransaction(
      { scope, flowIds: ['token-flow'], tokens, completeAuthorization, persistTokens },
      {
        ensureServerActive: jest.fn().mockResolvedValue(true),
        inactiveServerError: () => new Error('deleted'),
        invalidateRecoveryGeneration: jest.fn().mockResolvedValue('generation-b'),
        persistPublicationRetry: jest.fn().mockResolvedValue('prepared-v1'),
        clearPublicationRetry: jest.fn().mockResolvedValue(undefined),
        flowManager,
        retryDelaysMs: [0],
      },
    );
    expect(transactionResult).toEqual({
      access_token: 'fresh',
      publication_generation: 'generation-b',
    });

    const released = { access_token: 'fresh', publication_generation: 'generation-b' };
    expect(completeAuthorization).toHaveBeenCalledWith(released);
    expect(completeAuthorization.mock.calls[0][0]).toBe(transactionResult);
    expect(flowManager.settleFlowIfCurrent).toHaveBeenCalledWith(
      'token-flow',
      'mcp_get_tokens',
      123,
      '',
      released,
    );
  });

  it('releases the committed tokens unchanged when the publication reports no generation', async () => {
    const tokens = { access_token: 'fresh' };
    const persistTokens = jest.fn(async (_tokens, onStoreCommitted) => {
      await onStoreCommitted(tokens);
      return tokens;
    });
    const completeAuthorization = jest.fn().mockResolvedValue(undefined);
    const flowManager = {
      getFlowState: jest.fn().mockResolvedValue({
        type: 'mcp_get_tokens',
        status: 'PENDING',
        createdAt: 123,
        metadata: {},
      }),
      deleteFlow: jest.fn(),
      settleFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
    };

    await persistMCPAuthorizationTransaction(
      { scope, flowIds: ['token-flow'], tokens, completeAuthorization, persistTokens },
      {
        ensureServerActive: jest.fn().mockResolvedValue(true),
        inactiveServerError: () => new Error('deleted'),
        invalidateRecoveryGeneration: jest.fn().mockResolvedValue(undefined),
        persistPublicationRetry: jest.fn().mockResolvedValue('prepared-v1'),
        clearPublicationRetry: jest.fn().mockResolvedValue(undefined),
        flowManager,
        retryDelaysMs: [0],
      },
    );

    expect(completeAuthorization).toHaveBeenCalledWith(tokens);
    expect(completeAuthorization.mock.calls[0][0]).toBe(tokens);
    expect(flowManager.settleFlowIfCurrent).toHaveBeenCalledWith(
      'token-flow',
      'mcp_get_tokens',
      123,
      '',
      tokens,
    );
  });
});

describe('finalizeMCPAuthorizationMutation', () => {
  it('publishes and disconnects after any write in a partial batch commits', async () => {
    const invalidateRecoveryGeneration = jest.fn().mockResolvedValue(undefined);
    const persistPublicationRetry = jest.fn();
    const clearPublicationRetry = jest.fn().mockResolvedValue(undefined);
    const clearLocalRecovery = jest.fn();
    const disconnectUserConnection = jest.fn().mockResolvedValue(undefined);

    await expect(
      finalizeMCPAuthorizationMutation(
        {
          scope,
          mutationResults: [{ id: 'saved' }, new Error('later field failed')],
          publicationRetryVersion: 'prepared-v1',
        },
        {
          invalidateRecoveryGeneration,
          persistPublicationRetry,
          clearPublicationRetry,
          clearLocalRecovery,
          disconnectUserConnection,
          retryDelaysMs: [0],
        },
      ),
    ).resolves.toBe(true);

    expect(invalidateRecoveryGeneration).toHaveBeenCalledWith(scope);
    expect(persistPublicationRetry).not.toHaveBeenCalled();
    expect(clearPublicationRetry).toHaveBeenCalledWith(scope, 'prepared-v1');
    expect(clearLocalRecovery).toHaveBeenCalledWith(scope.userId, scope.serverName, undefined);
    expect(disconnectUserConnection).toHaveBeenCalledWith(scope.userId, scope.serverName);
  });

  it('disconnects and completes teardown before surfacing a publication failure', async () => {
    const error = new Error('cache unavailable');
    const disconnectUserConnection = jest.fn().mockRejectedValue(new Error('disconnect failed'));
    const onDisconnectError = jest.fn();
    const afterDisconnect = jest.fn().mockResolvedValue(undefined);

    await expect(
      finalizeMCPAuthorizationMutation(
        { scope, mutationResults: [error], teardown: true },
        {
          invalidateRecoveryGeneration: jest.fn().mockRejectedValue(error),
          disconnectUserConnection,
          retryDelaysMs: [0],
          onDisconnectError,
          afterDisconnect,
        },
      ),
    ).rejects.toBe(error);

    expect(onDisconnectError).toHaveBeenCalledWith(expect.any(Error));
    expect(afterDisconnect).toHaveBeenCalledTimes(1);
  });

  it('writes a second durable intent before teardown token cleanup and fences it afterward', async () => {
    const invalidateRecoveryGeneration = jest.fn().mockResolvedValue(undefined);
    const persistPublicationRetry = jest.fn().mockResolvedValue('cleanup-v2');
    const clearPublicationRetry = jest.fn().mockResolvedValue(undefined);
    const disconnectUserConnection = jest.fn().mockResolvedValue(undefined);
    const afterDisconnect = jest.fn().mockResolvedValue(undefined);

    await finalizeMCPAuthorizationMutation(
      {
        scope,
        mutationResults: [{}],
        publicationRetryVersion: 'credentials-v1',
        teardown: true,
      },
      {
        invalidateRecoveryGeneration,
        persistPublicationRetry,
        clearPublicationRetry,
        disconnectUserConnection,
        afterDisconnect,
        retryDelaysMs: [0],
      },
    );

    expect(invalidateRecoveryGeneration).toHaveBeenCalledTimes(2);
    expect(disconnectUserConnection.mock.invocationCallOrder[0]).toBeLessThan(
      persistPublicationRetry.mock.invocationCallOrder[0],
    );
    expect(persistPublicationRetry.mock.invocationCallOrder[0]).toBeLessThan(
      afterDisconnect.mock.invocationCallOrder[0],
    );
    expect(afterDisconnect.mock.invocationCallOrder[0]).toBeLessThan(
      invalidateRecoveryGeneration.mock.invocationCallOrder[1],
    );
    expect(clearPublicationRetry).toHaveBeenNthCalledWith(1, scope, 'credentials-v1');
    expect(clearPublicationRetry).toHaveBeenNthCalledWith(2, scope, 'cleanup-v2');
  });

  it('does nothing when every ordinary credential mutation failed', async () => {
    const invalidateRecoveryGeneration = jest.fn();
    const disconnectUserConnection = jest.fn();
    const clearPublicationRetry = jest.fn().mockResolvedValue(undefined);

    await expect(
      finalizeMCPAuthorizationMutation(
        {
          scope,
          mutationResults: [new Error('failed')],
          publicationRetryVersion: 'prepared-v1',
        },
        { invalidateRecoveryGeneration, disconnectUserConnection, clearPublicationRetry },
      ),
    ).resolves.toBe(false);

    expect(invalidateRecoveryGeneration).not.toHaveBeenCalled();
    expect(disconnectUserConnection).not.toHaveBeenCalled();
    expect(clearPublicationRetry).toHaveBeenCalledWith(scope, 'prepared-v1');
  });
});
