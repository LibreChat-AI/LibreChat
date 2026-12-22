import { tool } from '@langchain/core/tools';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { emptyCheckpoint, INTERRUPT } from '@langchain/langgraph-checkpoint';
import { Run, Providers, HookRegistry, FakeChatModel } from '@librechat/agents';
import type { CheckpointRepository } from '@librechat/data-schemas';
import {
  LazyMongoSaver,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  LIBRECHAT_CHECKPOINT_STORAGE_OWNER_KEY,
  LIBRECHAT_CHECKPOINT_OWNER_KEY,
} from '../checkpointer';

function storage(): CheckpointRepository {
  return {
    setup: jest.fn(async () => []),
    setupOwnershipIndexes: jest.fn(async () => {}),
    get: jest.fn(async () => null),
    list: jest.fn(async function* () {}),
    readWrites: jest.fn(async () => []),
    save: jest.fn(async () => {}),
    saveWrites: jest.fn(async () => {}),
    measureMetadata: jest.fn(() => 0),
    deleteThread: jest.fn(async () => {}),
    captureGeneration: jest.fn(async () => []),
    deleteGeneration: jest.fn(async () => {}),
    deleteReference: jest.fn(async () => {}),
    deleteReferences: jest.fn(async () => {}),
    deleteOwnedScope: jest.fn(async () => {}),
    deleteOwned: jest.fn(async () => {}),
  };
}
const metadata = { source: 'input' as const, step: -1, writes: null, parents: {} };

test('ordinary clean chat never reaches the repository or serializes metadata', async () => {
  const repository = storage();
  const saver = new LazyMongoSaver({ repository, conversationId: 'root' });
  await saver.put({ configurable: { thread_id: 'root' } }, emptyCheckpoint(), metadata);
  expect(repository.save).not.toHaveBeenCalled();
  expect(repository.saveWrites).not.toHaveBeenCalled();
  expect(repository.measureMetadata).not.toHaveBeenCalled();
});

test.each([true, false])(
  'child persistence is injected byte storage with writes-first=%s',
  async (writesFirst) => {
    const repository = storage();
    const saver = new LazyMongoSaver({ repository, conversationId: 'trusted-root' });
    const checkpoint = emptyCheckpoint();
    const config = {
      configurable: {
        thread_id: 'subagent:not-the-root',
        checkpoint_ns: '',
        checkpoint_id: checkpoint.id,
        [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: 'generation',
        [LIBRECHAT_CHECKPOINT_STORAGE_OWNER_KEY]: 'owner',
        [LIBRECHAT_CHECKPOINT_OWNER_KEY]: 'owner',
      },
    };
    const put = () => saver.put(config, checkpoint, metadata);
    const writes = () => saver.putWrites(config, [[INTERRUPT, { id: 'pause' }]], 'task');
    if (writesFirst) {
      await writes();
      await put();
    } else {
      await put();
      await writes();
    }
    expect(repository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'subagent:not-the-root',
        checkpointNs: 'generation',
        owner: 'owner',
      }),
      expect.objectContaining({
        checkpoint: { type: expect.any(String), bytes: expect.any(Uint8Array) },
        metadata: { type: expect.any(String), bytes: expect.any(Uint8Array) },
      }),
      { rootConversationId: 'trusted-root', storageOwner: 'owner' },
    );
    expect(repository.saveWrites).toHaveBeenCalledWith(
      expect.objectContaining({ checkpointId: checkpoint.id, checkpointNs: 'generation' }),
      [
        expect.objectContaining({
          taskId: 'task',
          channel: INTERRUPT,
          value: { type: expect.any(String), bytes: expect.any(Uint8Array) },
        }),
      ],
      { replace: true, rootConversationId: 'trusted-root', storageOwner: 'owner' },
    );
  },
);

test('failed interrupt persistence unanchors an ordinary checkpoint through the injected boundary', async () => {
  const repository = storage();
  const saver = new LazyMongoSaver({ repository });
  const checkpoint = emptyCheckpoint();
  const config = { configurable: { thread_id: 'root', checkpoint_id: checkpoint.id } };
  jest.mocked(repository.saveWrites).mockRejectedValueOnce(new Error('unavailable'));
  await expect(saver.putWrites(config, [[INTERRUPT, 'pause']], 'task')).rejects.toThrow(
    'unavailable',
  );
  await saver.put(config, checkpoint, metadata);
  expect(repository.save).not.toHaveBeenCalled();
});

test('a blocking Stop hook continues the completed reply without persisting clean segments', async () => {
  const repository = storage();
  const checkpointer = new LazyMongoSaver({
    repository,
    conversationId: 'root',
    stopContinuation: true,
  });
  const hooks = new HookRegistry();
  hooks.register('Stop', {
    hooks: [
      async ({ stopHookActive }) =>
        stopHookActive ? {} : { decision: 'block', additionalContext: 'Double check' },
    ],
  });
  const run = await Run.create({
    runId: 'stop-test',
    skipCleanup: true,
    tokenCounter: () => 1,
    hooks,
    graphConfig: {
      type: 'standard',
      maxContextTokens: 100_000,
      llmConfig: { provider: Providers.OPENAI, streaming: true, apiKey: 'test' },
      tools: [tool(async () => 'Friday', { name: 'weekday', description: 'Today' })],
      compileOptions: { checkpointer },
    },
  });
  if (!run.Graph) throw new Error('Missing graph');
  run.Graph.overrideModel = new FakeChatModel({
    responses: ['', 'First', 'Checked'],
    toolCalls: [{ name: 'weekday', id: 'day', args: {}, type: 'tool_call' }],
  });
  await run.processStream(
    { messages: [new HumanMessage('hello')] },
    {
      configurable: {
        thread_id: 'root',
        [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: 'generation',
        [LIBRECHAT_CHECKPOINT_OWNER_KEY]: 'owner',
      },
      version: 'v2',
    },
  );
  expect(run.Graph.messages.map((message) => message.content)).toEqual([
    'hello',
    '',
    'Friday',
    'First',
    expect.stringContaining('Double check'),
    'Checked',
  ]);
  expect(repository.save).not.toHaveBeenCalled();
});

test('a completed segment stays local to its generation and yields to a subsequent pause', async () => {
  const repository = storage();
  const saver = new LazyMongoSaver({ repository, stopContinuation: true });
  const scope = { thread_id: 'chat', [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: 'first' };
  const saved = await saver.put({ configurable: scope }, emptyCheckpoint(), metadata);
  const replacement = { ...saved.configurable, [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: 'second' };
  expect(await saver.getTuple({ configurable: replacement })).toBeUndefined();
  const pause = emptyCheckpoint();
  await saver.putWrites(
    { configurable: { ...scope, checkpoint_id: pause.id } },
    [[INTERRUPT, 'pause']],
    'task',
  );
  await saver.put(saved, pause, metadata);
  expect(await saver.getTuple(saved)).toBeUndefined();
});
