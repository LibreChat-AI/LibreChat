import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { Constants } from 'librechat-data-provider';
import { withMongo } from './db';
import { getAccessToken, replyPrompt, requestJson } from './helpers';

test.skip(process.env.E2E_FIXED_CHAT_RACE !== 'true', 'Requires the fixed-chat replica profile');

for (const simultaneous of [false, true]) {
  test(
    simultaneous
      ? 'admits only one of two simultaneous claims across replicas'
      : 'lets only one replica reach the provider until the fixed chat turn is durable',
    async ({ page, request, baseURL }) => {
      test.setTimeout(120_000);
      if (!baseURL) throw new Error('Expected a base URL');
      const id = randomUUID();
      const gate = join(__dirname, '../../.generated', `fixed-chat-${id}.release`);
      const audit = join(__dirname, '../../.generated', `fixed-chat-${id}.calls`);
      const fixed = `E2E_FIXED_CHAT_RACE:${id}:fixed`;
      const ordinary = `E2E_FIXED_CHAT_RACE:${id}:ordinary`;
      const calls = () =>
        readFile(audit, 'utf8').then(
          (text) => text.trim().split('\n'),
          () => [],
        );
      const replica = (index: number, path: string) => {
        const url = new URL(path, baseURL);
        url.port = String(Number(new URL(baseURL).port) + index);
        return url.href;
      };
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const headers = { Authorization: `Bearer ${token}` };
      const agent = await requestJson<{ id: string }>(page, {
        path: '/api/agents',
        token,
        method: 'POST',
        body: { name: `Fixed chat race ${id}`, provider: 'Mock Provider A', model: 'mock-model-a' },
      });
      let scheduleId: string | undefined;
      let admission: string | undefined;
      let contender: ReturnType<typeof request.post> | undefined;
      const holdBoth = join(__dirname, '../../.generated', `fixed-chat-${id}.hold-both`);
      try {
        const send = (
          index: number,
          text: string,
          conversationId: string,
          parentMessageId: string,
          messageId: string,
        ) =>
          request.post(replica(index, '/api/agents/chat/agents'), {
            headers,
            data: {
              text,
              conversationId,
              parentMessageId,
              messageId,
              agent_id: agent.id,
              sender: 'User',
              isCreatedByUser: true,
              endpoint: 'agents',
              endpointType: 'agents',
              isTemporary: false,
              isRegenerate: false,
              generationProtocolVersion: 2,
            },
          });
        const initial = await send(
          2,
          replyPrompt(id),
          'new',
          String(Constants.NO_PARENT),
          randomUUID(),
        );
        await expect(initial).toBeOK();
        const { conversationId }: { conversationId: string } = await initial.json();
        const response = () =>
          withMongo(async (db) =>
            db.collection('conversations').findOne(
              { conversationId },
              {
                projection: {
                  lastResponseMessageId: 1,
                  fixedScheduleHold: 1,
                  user: 1,
                  tenantId: 1,
                },
              },
            ),
          );
        const idle = async () => {
          const status = await request.get(
            replica(2, `/api/agents/chat/status/${conversationId}`),
            {
              headers,
            },
          );
          return status.ok() && (await status.json()).active === false;
        };
        await expect
          .poll(async () => (await response())?.lastResponseMessageId)
          .toEqual(expect.any(String));
        await expect.poll(idle).toBe(true);
        const seed = await response();
        const anchor = seed?.lastResponseMessageId;
        const lockKey = `chat-generation:${JSON.stringify([seed?.tenantId ?? null, String(seed?.user), conversationId])}`;
        const claimReleased = () =>
          withMongo(
            async (db) => (await db.collection('resourcelocks').findOne({ key: lockKey })) == null,
          );
        await expect.poll(claimReleased).toBe(true);
        if (typeof anchor !== 'string') throw new Error('Expected a durable response anchor');
        const created = await request.post(replica(1, '/api/schedules'), {
          headers,
          data: {
            clientRequestId: randomUUID(),
            name: `Fixed chat ${id}`,
            agent_id: agent.id,
            target: 'fixed',
            targetConversationId: conversationId,
            prompt: fixed,
            cadence: { frequency: 'daily', hour: 8, minute: 0 },
            timezone: 'UTC',
            enabled: false,
          },
        });
        await expect(created).toBeOK();
        ({ id: scheduleId } = await created.json());
        expect(scheduleId).toEqual(expect.any(String));
        if (simultaneous) {
          admission = join(__dirname, '../../.generated', `fixed-chat-admission-${conversationId}`);
          await Promise.all([writeFile(`${admission}.armed`, ''), writeFile(holdBoth, '')]);
        }
        const run = await request.post(replica(1, `/api/schedules/${scheduleId}/run`), { headers });
        await expect(run).toBeOK();
        if (admission) {
          const barrier = admission;
          const arrived = (side: string) => readFile(`${barrier}.${side}`, 'utf8').catch(() => '');
          await expect.poll(() => arrived('fixed')).toMatch(/^[12]$/);
          const fixedReplica = Number(await arrived('fixed'));
          const ordinaryReplica = fixedReplica === 1 ? 2 : 1;
          contender = send(ordinaryReplica, ordinary, conversationId, anchor, randomUUID());
          await expect.poll(() => arrived('ordinary')).toBe(String(ordinaryReplica));
          expect(await calls()).toEqual([]);
          await writeFile(`${barrier}.start`, '');

          const ordinaryResult = await contender;
          if (ordinaryResult.status() === 503) {
            expect(ordinaryResult.headers()['retry-after']).toBe('1');
            expect(await ordinaryResult.json()).toMatchObject({ code: 'SERVER_NOT_READY' });
            await expect.poll(calls).toEqual([`fixed:${fixedReplica}`]);
          } else {
            await expect(ordinaryResult).toBeOK();
            const delivery = () =>
              withMongo((db) =>
                db.collection('agenttriggerdeliveries').findOne({
                  'envelope.event.source.type': 'schedule',
                  'envelope.event.source.id': scheduleId,
                }),
              );
            await expect.poll(delivery).toMatchObject({
              lastError: { code: 'SERVER_NOT_READY', retryable: true, status: 503 },
            });
            await expect.poll(calls).toEqual([`ordinary:${ordinaryReplica}`]);
          }
          return;
        }

        await expect
          .poll(calls, { timeout: 30_000 })
          .toEqual([expect.stringMatching(/^fixed:[12]$/)]);
        const [winner] = await calls();
        const loser = winner === 'fixed:1' ? 2 : 1;

        const messageId = randomUUID();
        const rejected = await send(loser, ordinary, conversationId, anchor, messageId);
        expect(rejected.status()).toBe(503);
        expect(rejected.headers()['retry-after']).toBe('1');
        expect(await rejected.json()).toMatchObject({ code: 'SERVER_NOT_READY' });
        expect(await calls()).toEqual([winner]);
        expect(await claimReleased()).toBe(false);

        await writeFile(gate, 'release');
        await expect
          .poll(
            async () => {
              const row = await response();
              return row?.fixedScheduleHold == null && row?.lastResponseMessageId !== anchor
                ? row?.lastResponseMessageId
                : undefined;
            },
            { timeout: 30_000 },
          )
          .toEqual(expect.any(String));
        await expect.poll(claimReleased).toBe(true);
        const next = (await response())?.lastResponseMessageId;
        if (typeof next !== 'string') throw new Error('Expected the fixed turn to be durable');
        const fixedReply = await withMongo((db) =>
          db.collection('messages').findOne({ conversationId, messageId: next }),
        );
        expect(fixedReply).toMatchObject({ isCreatedByUser: false, unfinished: false });
        expect(JSON.stringify(fixedReply?.content)).toContain(`fixed race reply ${id}`);
        const retried = await send(loser, ordinary, conversationId, next, messageId);
        await expect(retried).toBeOK();
        await expect.poll(calls, { timeout: 30_000 }).toEqual([winner, `ordinary:${loser}`]);
        await expect
          .poll(async () => {
            const row = await response();
            return (
              typeof row?.lastResponseMessageId === 'string' && row.lastResponseMessageId !== next
            );
          })
          .toBe(true);
        await expect.poll(idle).toBe(true);
      } finally {
        if (admission) await writeFile(`${admission}.start`, '');
        await writeFile(gate, 'release');
        await contender?.catch(() => undefined);
        if (scheduleId)
          await request.delete(replica(1, `/api/schedules/${scheduleId}`), { headers });
        await request.delete(replica(2, `/api/agents/${agent.id}`), { headers });
        await Promise.all(
          [
            gate,
            audit,
            holdBoth,
            ...(admission
              ? ['armed', 'start', 'fixed', 'ordinary'].map((suffix) => `${admission}.${suffix}`)
              : []),
          ].map((file) => rm(file, { force: true })),
        );
      }
    },
  );
}
