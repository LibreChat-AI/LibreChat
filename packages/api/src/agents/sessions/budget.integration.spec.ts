import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createMethods } from '@librechat/data-schemas';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createSessionSpend, sessionRunBudgetPolicy } from './budget';
import { asTurn } from '~/agents/chat/turn.helper';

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
      ...asTurn({ triggered: true }),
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
          const {
            captureTurnOrigin,
            createSessionSpend,
            sessionRunBudgetPolicy,
          } = require('./dist/index.cjs');
          const [uri, raw] = process.argv.slice(1);
          const { request, scope, url, input } = JSON.parse(raw);
          // The origin of a request never travels in JSON, so each process marks its own.
          captureTurnOrigin(request, true);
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
            process.send('ready');
            process.once('message', () => {
              spend(url, input).catch(fail);
            });
          }
          function fail(error) {
            console.error(error);
            process.exit(1);
          }
          run().catch(fail);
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
    const receive = async (stage: string, timeoutMs: number) => {
      const wait = new AbortController();
      const timeout = setTimeout(
        () => wait.abort(new Error(`Worker timed out during ${stage}`)),
        timeoutMs,
      );
      try {
        const [message] = await Promise.race([
          once(worker, 'message', { signal: wait.signal }),
          exited.then(() => {
            throw new Error(`Worker exited during ${stage}`);
          }),
        ]);
        return message;
      } finally {
        clearTimeout(timeout);
        wait.abort();
      }
    };
    try {
      expect(await receive('startup', 60_000)).toBe('ready');
      // Start the reservation deadline only once the child loaded the API and connected to Mongo.
      const reserved = receive('reservation', 10_000);
      worker.send('reserve');
      const ledgerId = await reserved;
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
      worker.kill('SIGKILL');
      await exited;
    }
  } finally {
    await successor.disconnect();
    await mongo.stop();
  }
}, 90_000);
