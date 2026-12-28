import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { conversationImportsSchema } from 'librechat-data-provider';
import type { ConversationImportJob } from 'librechat-data-provider';
import { createImportJobs, importOwner } from './jobs';
import { createDistributedLock } from '~/cache/lock';

function setup() {
  const values = new Map<string, ConversationImportJob>();
  let ready!: () => void;
  const preview = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const jobs = createImportJobs(
    {
      async get(key) {
        return values.get(key);
      },
      async set(key, job) {
        values.set(key, job);
        if (job.state === 'ready') {
          ready();
        }
        return true;
      },
      async delete(key) {
        return values.delete(key);
      },
    },
    createDistributedLock(),
  );
  return { jobs, preview, values };
}

const limits = conversationImportsSchema.parse({});
const key = importOwner({ id: 'alice', tenantId: 'one' });

it('reserves one active job and rejects control from another user or tenant', async () => {
  const { jobs } = setup();
  const results = await Promise.all([
    jobs.start(key, limits.leaseSeconds),
    jobs.start(key, limits.leaseSeconds),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const job = await jobs.get(key);
  for (const other of [
    importOwner({ id: 'bob', tenantId: 'one' }),
    importOwner({ id: 'alice', tenantId: 'two' }),
  ]) {
    expect(await jobs.get(other)).toBeUndefined();
    expect(await jobs.act(other, job!.id, 'cancel')).toBeUndefined();
  }
  expect((await jobs.get(key))?.state).toBe('inspecting');
});

it('waits for confirmation, finishes an in-flight save and cancels before the next record', async () => {
  const { jobs, preview } = setup();
  const job = (await jobs.start(key, limits.leaseSeconds))!;
  const dir = await mkdtemp(join(tmpdir(), 'conversation-job-'));
  const path = join(dir, 'upload');
  try {
    await writeFile(path, JSON.stringify([{ mapping: {} }, { mapping: {} }]));
    const saved: string[] = [];
    const done = jobs.run(key, job, { path, limits }, async (row) => {
      await jobs.act(key, job.id, 'cancel');
      saved.push(row.format);
      return true;
    });
    await preview;
    expect(saved).toEqual([]);
    expect(await jobs.get(key)).toMatchObject({ state: 'ready', total: 2 });
    await jobs.act(key, job.id, 'confirm');
    await done;
    expect(saved).toEqual(['ChatGPT']);
    expect(await jobs.get(key)).toMatchObject({ state: 'cancelled', imported: 1 });
    expect(await jobs.act(key, job.id, 'confirm')).toBeUndefined();
    await jobs.act(key, job.id, 'dismiss');
    expect(await jobs.get(key)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('refuses to confirm an abandoned preview and reports expiry after a restart', async () => {
  const { jobs, values } = setup();
  const custom = conversationImportsSchema.parse({ leaseSeconds: 5 });
  const job = (await jobs.start(key, custom.leaseSeconds))!;
  values.set(key, { ...values.get(key)!, state: 'ready' });
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
  try {
    expect(await jobs.act(key, job.id, 'confirm')).toBeUndefined();
    expect(await jobs.get(key)).toMatchObject({ state: 'failed', error: 'expired' });
    expect(await jobs.start(key, limits.leaseSeconds)).toMatchObject({ state: 'inspecting' });
  } finally {
    now.mockRestore();
  }
});

it('holds a confirmed import until a place is free, and still cancels it', async () => {
  const { jobs, preview } = setup();
  const job = (await jobs.start(key, limits.leaseSeconds))!;
  const dir = await mkdtemp(join(tmpdir(), 'conversation-job-'));
  const path = join(dir, 'upload');
  try {
    await writeFile(path, JSON.stringify([{ mapping: {} }]));
    const save = jest.fn(async () => true);
    const slot = { take: jest.fn(() => false), free: jest.fn() };
    const done = jobs.run(key, job, { path, limits, slot }, save);
    await preview;
    await jobs.act(key, job.id, 'confirm');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(save).not.toHaveBeenCalled();
    await jobs.act(key, job.id, 'cancel');
    await done;
    expect(save).not.toHaveBeenCalled();
    expect(await jobs.get(key)).toMatchObject({ state: 'cancelled', imported: 0 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
