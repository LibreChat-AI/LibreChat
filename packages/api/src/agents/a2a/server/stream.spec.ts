import { TaskState } from '@a2a-js/sdk';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { Task } from '@a2a-js/sdk';
import type { TaskJob } from './stream';
import { diffTask, followTask, StreamSlots } from './stream';
import { answerArtifact } from './task';

const task = (state: TaskState, text?: string): Task => ({
  id: 't',
  contextId: 'c',
  history: [],
  metadata: undefined,
  status: { state, message: undefined, timestamp: undefined },
  artifacts: text ? [answerArtifact(text)] : [],
});
const {
  TASK_STATE_WORKING: WORKING,
  TASK_STATE_COMPLETED: COMPLETED,
  TASK_STATE_INPUT_REQUIRED: INPUT_REQUIRED,
} = TaskState;
const REVIEW = {
  providerExecutionId: 'run',
  expiresAt: Date.now() + 60_000,
  partialResponseJSON: '{}',
};

const read = (before: Task | undefined, after: Task) =>
  diffTask(before, after).map(({ payload }) => {
    if (payload?.$case !== 'artifactUpdate') return payload?.$case;
    const { artifact, append, lastChunk } = payload.value;
    const content = artifact?.parts[0].content;
    return [content?.$case === 'text' && content.value, append, lastChunk];
  });

it('begins with the task, and then sends only what is new', () => {
  expect(read(undefined, task(WORKING, 'One'))).toEqual(['task']);
  expect(read(task(WORKING), task(WORKING, 'One'))).toEqual([['One', false, false]]);
  expect(read(task(WORKING, 'One'), task(WORKING, 'One two'))).toEqual([[' two', true, false]]);
  expect(read(task(WORKING, 'One'), task(WORKING, 'One'))).toEqual([]);
  expect(read(task(WORKING, 'One'), task(COMPLETED, 'One two'))).toEqual([
    [' two', true, true],
    'statusUpdate',
  ]);
});

it('replaces an answer that was written anew', () => {
  expect(read(task(WORKING, 'One'), task(WORKING, 'Two'))).toEqual([['Two', false, false]]);
});

it('counts the open calls of a process and of each key, and gives a place back once', () => {
  const slots = new StreamSlots();
  const limits = { maxStreams: 3, maxStreamsPerKey: 2 };
  const first = slots.take('a', limits);
  expect(slots.take('a', limits)).toBeDefined();
  expect(slots.take('a', limits)).toBeUndefined();
  expect(slots.take('b', limits)).toBeDefined();
  expect(slots.take('c', limits)).toBeUndefined();
  first?.();
  first?.();
  expect(slots.size).toBe(2);
  expect(slots.take('a', limits)).toBeDefined();
  expect(slots.take('a', limits)).toBeUndefined();
});

it('shows the next question at once, although the run waits as it did before', async () => {
  const paused = (actionId: string): StoredResponseRecord => ({
    userId: 'owner',
    agentId: 'agent',
    fingerprint: 'f',
    responseId: 'resp',
    requestJSON: '{}',
    revision: 1,
    requestKey: 'a2a:1',
    createdAt: new Date(),
    updatedAt: new Date(),
    status: 'requires_action',
    conversationId: 'context',
    parentMessageId: 'parent',
    review: { ...REVIEW, actionId },
  });
  let record = paused('first');
  const job: TaskJob = { status: 'requires_action', createdAt: 1, pendingActionId: 'first' };
  const shown: string[] = [];
  const updates = followTask(
    {
      readJob: async () => job,
      readRecord: async () => record,
      refresh: async () => record,
      toTask: async ({ review }) => {
        shown.push(review!.actionId);
        return task(review!.actionId === 'first' ? WORKING : INPUT_REQUIRED);
      },
    },
    record,
    { intervalMs: 5, recheckMs: 60_000, durationMs: 5_000, signal: new AbortController().signal },
  );
  await updates.next();
  job.pendingActionId = 'second';
  record = paused('second');
  const next = await updates.next();
  expect(next.value?.status?.state).toBe(INPUT_REQUIRED);
  expect(shown).toEqual(['first', 'second']);
});
