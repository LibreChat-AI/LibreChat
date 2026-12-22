import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConversationImportJob } from 'librechat-data-provider';
import { createConversationImportHandlers } from './routes';
import { createDistributedLock } from '~/cache/lock';

type Handlers = ReturnType<typeof createConversationImportHandlers>;
type Response = Parameters<Handlers['status']>[1];
type Request = Parameters<Handlers['status']>[0];

function response() {
  const result = { code: 200, body: undefined as { job?: ConversationImportJob } | undefined };
  const res = {
    status(code: number) {
      result.code = code;
      return res;
    },
    json(body: { job?: ConversationImportJob }) {
      result.body = body;
      return res;
    },
    set: () => res,
  };
  return { result, res: res as never as Response };
}

it('frees the import place while a preview waits and takes it again to import', async () => {
  const values = new Map<string, ConversationImportJob>();
  const handlers = createConversationImportHandlers({
    cache: {
      get: async (key: string) => values.get(key),
      set: async (key: string, job: ConversationImportJob) => !!values.set(key, job),
      delete: async (key: string) => values.delete(key),
    },
    lock: createDistributedLock(),
    upload: jest.fn(),
    logger: { error: jest.fn() },
  } as never);
  const dir = await mkdtemp(join(tmpdir(), 'conversation-slots-'));
  const config = { config: { conversationImports: { maxConcurrent: 1 } } } as never;

  async function call(handler: keyof Handlers, id: string, extra: Partial<Request> = {}) {
    const { res, result } = response();
    const request = { user: { id }, config, params: { id: '' }, ...extra } as Request;
    await (handlers[handler] as Handlers['status'])(request, res);
    return result;
  }
  async function upload(id: string) {
    const path = join(dir, id);
    await writeFile(path, JSON.stringify([{ mapping: {} }]));
    return call('inspect', id, { file: { path } });
  }
  async function state(id: string, expected: ConversationImportJob['state']) {
    for (let retry = 0; retry < 100; retry++) {
      const job = (await call('status', id)).body?.job;
      if (job?.state === expected) {
        return job;
      }
      await delay(50);
    }
    throw new Error(`${id} never became ${expected}`);
  }

  try {
    expect((await upload('alice')).code).toBe(202);
    const alice = await state('alice', 'ready');
    expect((await upload('bob')).code).toBe(202);
    const bob = await state('bob', 'ready');
    expect((await upload('alice')).code).toBe(409);

    for (const [id, job] of [
      ['alice', alice],
      ['bob', bob],
    ] as const) {
      await call('update', id, { params: { id: job.id }, body: { action: 'cancel' } });
      await state(id, 'cancelled');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
