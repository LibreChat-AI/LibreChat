import { TaskState } from '@a2a-js/sdk';
import type { Task } from '@a2a-js/sdk';
import { diffTask, StreamSlots } from './stream';
import { answerArtifact } from './task';

const task = (state: TaskState, text?: string): Task => ({
  id: 't',
  contextId: 'c',
  history: [],
  metadata: undefined,
  status: { state, message: undefined, timestamp: undefined },
  artifacts: text ? [answerArtifact(text)] : [],
});
const { TASK_STATE_WORKING: WORKING, TASK_STATE_COMPLETED: COMPLETED } = TaskState;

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
