import { expect, test } from '@playwright/test';
import { withMongo } from '../db';

test.describe('checkpointer startup readiness', () => {
  test('durable agent checkpointer indexes are ready when /readyz returns 200 @scenario:checkpointer-warmed-before-readyz', async ({
    request,
  }) => {
    const ready = await request.get('/readyz');
    expect(ready.status()).toBe(200);
    expect(await ready.text()).toBe('OK');

    const { checkpointIndexes, writeIndexes } = await withMongo(async (db) => ({
      checkpointIndexes: await db.collection('agent_checkpoints').indexes(),
      writeIndexes: await db.collection('agent_checkpoint_writes').indexes(),
    }));

    expect(checkpointIndexes.some((index) => index.name === 'thread_ns_checkpoint_idx')).toBe(true);
    expect(checkpointIndexes.some((index) => index.expireAfterSeconds != null)).toBe(true);
    expect(writeIndexes.some((index) => index.name === 'thread_ns_checkpoint_task_idx')).toBe(true);
    expect(writeIndexes.some((index) => index.expireAfterSeconds != null)).toBe(true);
  });
});
