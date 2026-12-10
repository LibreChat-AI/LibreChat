import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createMethods } from '@librechat/data-schemas';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createSessionSpend, sessionRunBudgetPolicy } from './budget';

const url = 'https://api.openai.com/v1/chat/completions';
const input = {
  method: 'POST',
  body: JSON.stringify({
    model: 'gpt-4o-mini-2024-07-18',
    messages: [{ role: 'user', content: 'Hello' }],
    stream: false,
    max_tokens: 100,
  }),
};
const pricing = {
  getMultiplier: ({ tokenType }: { tokenType?: string }) => (tokenType === 'prompt' ? 0.15 : 0.6),
  getCacheMultiplier: () => 0.075,
};

it('retains the reservation after a worker crashes and refuses an over-budget retry before transport', async () => {
  const mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  const successor = new mongoose.Mongoose();
  try {
    const uri = mongo.getUri();
    await successor.connect(uri);
    const request = {
      _isAgentTrigger: true,
      body: { sessionRunBudget: { id: randomUUID(), ceiling: 19_300 } },
    };
    const scope = { user: 'owner', tenant: 'tenant', stream: randomUUID(), existing: true };
    const worker = spawn(
      process.execPath,
      [
        '-e',
        `
          const mongoose = require('mongoose');
          const { createMethods } = require('@librechat/data-schemas');
          const { createSessionSpend, sessionRunBudgetPolicy } = require('./dist/index.cjs');
          const [uri, raw] = process.argv.slice(1);
          const { request, scope, url, input } = JSON.parse(raw);
          async function run() {
            await mongoose.connect(uri);
            const policy = sessionRunBudgetPolicy(request, undefined, { ...scope, createdAt: 1 });
            const spend = createSessionSpend(policy, createMethods(mongoose), {
              getMultiplier: ({ tokenType }) => tokenType === 'prompt' ? 0.15 : 0.6,
              getCacheMultiplier: () => 0.075,
            }, () => {
              process.send(policy.id);
              return new Promise(() => {});
            });
            await spend(url, input);
          }
          run().catch((error) => { console.error(error); process.exit(1); });
        `,
        uri,
        JSON.stringify({ request, scope, url, input }),
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        env: { ...process.env, USE_REDIS: 'false' },
      },
    );
    const exited = once(worker, 'exit');
    const wait = new AbortController();
    const timeout = setTimeout(() => wait.abort(), 10_000);
    try {
      // The signal comes from transport: the debit is durable, but no usage can settle it.
      const [ledgerId] = await Promise.race([
        once(worker, 'message', { signal: wait.signal }),
        exited.then(() => {
          throw new Error('Worker exited before reaching provider transport');
        }),
      ]);
      expect(worker.kill('SIGKILL')).toBe(true);
      await expect(exited).resolves.toEqual([null, 'SIGKILL']);

      const policy = sessionRunBudgetPolicy(request, undefined, { ...scope, createdAt: 2 });
      if (!policy) throw new Error('Expected spend protection to survive delivery replay');
      expect(policy.id).toBe(ledgerId);
      const transport = jest.fn(async () => new Response());
      const spend = createSessionSpend(policy, createMethods(successor), pricing, transport);
      await expect(spend(url, input)).rejects.toMatchObject({
        code: 'SESSION_RUN_BUDGET_EXHAUSTED',
      });
      expect(transport).not.toHaveBeenCalled();
    } finally {
      clearTimeout(timeout);
      wait.abort();
      worker.kill('SIGKILL');
      await exited;
    }
  } finally {
    await successor.disconnect();
    await mongo.stop();
  }
}, 60_000);
