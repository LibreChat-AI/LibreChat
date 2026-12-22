import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { roleDefaults, SystemRoles, ContentTypes } from 'librechat-data-provider';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import type { TMessage } from 'librechat-data-provider';
import type { AgentDetail } from './agents.helpers';
import { approvalCards, collapseComposerApproval, submitAndCapture } from './approvals.helpers';
import {
  MOCK_ENDPOINTS,
  getAccessToken,
  messagesView,
  replyPrompt,
  replyText,
  requestJson,
  sendMessage,
  sendMessageAndWaitForCompletion,
} from './helpers';
import { selectAgent } from './subagents.helpers';
import { withMongo } from './db';

interface Conversation {
  conversationId: string;
  title?: string | null;
  agent_id: string;
}

test.skip(process.env.E2E_STREAM_STORE !== 'redis', 'Exercises the Redis-backed session paths');

async function createAgent(page: Page, token: string, name: string, tools: string[]) {
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      tools,
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  expect(agent.name).toBe(name);
  return { id: agent.id, name };
}

function conversations(page: Page, token: string) {
  return requestJson<{ conversations: Conversation[] }>(page, { path: '/api/convos', token });
}

function messages(page: Page, token: string, id: string) {
  return requestJson<TMessage[]>(page, { path: `/api/messages/${encodeURIComponent(id)}`, token });
}

async function expectIdle(request: APIRequestContext, token: string, id: string) {
  await expect
    .poll(
      async () => {
        const response = await request.get(
          `/api/agents/chat/status/${id}?generationProtocolVersion=2`,
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        const data = response.ok() ? await response.json() : null;
        await response.dispose();
        return data?.active;
      },
      { timeout: 30_000 },
    )
    .toBe(false);
}

for (const mode of ['start', 'idle', 'running']) {
  test(
    mode === 'running'
      ? 'refuses an unprotected running target without queuing'
      : `approves and delivers ${mode} session work exactly once`,
    async ({ browser, baseURL }) => {
      test.setTimeout(150_000);
      const id = randomUUID();
      const tenantId = `session-tools-${id}`;
      const email = `${tenantId}@example.com`;
      const password = 'E2E-session-owner-1!';
      const context = await browser.newContext({
        baseURL,
        extraHTTPHeaders: { 'X-Tenant-Id': tenantId },
      });
      const gate = join(__dirname, '../../.generated', `session-target-${id}.release`);
      const tool = mode === 'start' ? 'start_session' : 'send_message';
      let token: string | undefined;
      let gateUsed = false;
      try {
        // The mock deployment initializes platform roles only. Provision the normal tenant USER role.
        await withMongo((db) =>
          db.collection('roles').insertOne({ ...roleDefaults.USER, tenantId }),
        );
        const registration = await context.request.post('/api/auth/register', {
          data: { email, password, confirm_password: password, name: 'Session Fixture Owner' },
        });
        await expect(registration).toBeOK();
        const login = await context.request.post('/api/auth/login', { data: { email, password } });
        await expect(login).toBeOK();
        const account: { token?: string; user?: { role?: string } } = await login.json();
        token = account.token;
        expect(account.user?.role).toBe(SystemRoles.USER);

        const source = await context.newPage();
        await source.goto('/c/new');
        const auth = await getAccessToken(source);
        token = auth;
        const sender = await createAgent(source, auth, `Session sender ${id}`, [tool]);
        const receiver = await createAgent(source, auth, `Session receiver ${id}`, ['calculator']);
        const title = `Approved session ${id}`;
        const label = `session-delivery-${id}`;
        const text = replyPrompt(label);
        const target = await context.newPage();
        let targetId: string | undefined;
        let targetTitle: string | undefined;
        let existing = new Set<string>();
        if (mode !== 'start') {
          await target.goto('/c/new');
          await selectAgent(target, receiver.name);
          await sendMessageAndWaitForCompletion(target, replyPrompt(`setup-${id}`));
          targetId = new URL(target.url()).pathname.split('/').at(-1);
          if (!targetId || targetId === 'new')
            throw new Error('Target conversation was not created');
          await expectIdle(context.request, auth, targetId);
          const list = await conversations(target, auth);
          const saved = list.conversations.find((row) => row.conversationId === targetId);
          if (!saved) throw new Error('Target conversation is missing from the saved list');
          targetTitle = saved.title || targetId;
          existing = new Set((await messages(target, auth, targetId)).map((row) => row.messageId));
          if (mode === 'running') {
            gateUsed = true;
            const response = await sendMessage(target, `E2E_SESSION_TARGET:${id}`);
            expect(await response.json()).toMatchObject({ generationProtocolVersion: 2 });
            await expect(
              messagesView(target).getByText(`Session target ready ${id}`),
            ).toBeVisible();
          }
        }

        await selectAgent(source, sender.name);
        const args = targetId
          ? { conversation_id: targetId, text }
          : { agent_id: receiver.id, title, text };
        await sendMessage(source, `E2E_SESSION_TOOL:${JSON.stringify({ id, tool, args })}`);
        if (mode === 'running') {
          await expect(
            messagesView(source).getByText(/E2E session outcome:.*not delivered:/),
          ).toBeVisible({ timeout: 30_000 });
          await expect(approvalCards(source)).toHaveCount(0);
          const queue = await requestJson<{ queuedTurns: object[] }>(target, {
            path: `/api/agents/chat/queued-turns?conversationId=${targetId}`,
            token: auth,
          });
          expect(queue.queuedTurns).toEqual([]);
          await writeFile(gate, 'release');
        } else {
          const card = approvalCards(source).first();
          await expect(card).toContainText(JSON.stringify(text), { timeout: 30_000 });
          await expect(card).toContainText(JSON.stringify(targetTitle ?? title));
          if (mode === 'start') await expect(card).toContainText(receiver.name);
          await collapseComposerApproval(source);
          const submit = card.getByRole('button', { name: 'Submit', exact: true });
          await expect(submit).toBeDisabled();
          await expect(card.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
          await expect(card.getByRole('button', { name: 'Always allow', exact: true })).toHaveCount(
            0,
          );
          if (targetId) {
            const before = await messages(target, auth, targetId);
            expect(
              before.some(
                (row) =>
                  row.text === text ||
                  row.content?.some(
                    (part) => part?.type === ContentTypes.STEER && part.steer === text,
                  ),
              ),
            ).toBe(false);
          } else {
            const before = await conversations(source, auth);
            expect(before.conversations.filter((row) => row.title === title)).toHaveLength(0);
          }

          await card.getByRole('button', { name: 'Approve', exact: true }).click();
          const { body } = await submitAndCapture(source, submit);
          expect(body.decisions).toEqual([
            expect.objectContaining({
              decision: 'approve',
              tool_call_id: `call_e2e_session_${id}`,
            }),
          ]);
          const result = mode === 'start' ? 'queued new session:' : 'queued as the next turn';
          await expect(
            messagesView(source).getByText(`E2E session outcome: ${result}`, {
              exact: mode !== 'start',
            }),
          ).toBeVisible({ timeout: 30_000 });

          // Retry the exact browser decision; the real resume endpoint must not run it again.
          const duplicate = await context.request.post('/api/agents/chat/resume', {
            headers: { Authorization: `Bearer ${auth}` },
            data: body,
          });
          expect([404, 409]).toContain(duplicate.status());
        }

        if (!targetId) {
          await expect
            .poll(
              async () => {
                const list = await conversations(source, auth);
                const matches = list.conversations.filter((row) => row.title === title);
                if (matches.length === 1) targetId = matches[0].conversationId;
                return matches.map((row) => row.agent_id);
              },
              { timeout: 30_000 },
            )
            .toEqual([receiver.id]);
        }
        if (!targetId) throw new Error('Approved session did not create a conversation');
        const conversation = targetId;
        const output =
          mode === 'running' ? `Session target complete ${id} [steers-seen=0]` : replyText(label);
        await expect
          .poll(
            async () => {
              const rows = await messages(source, auth, conversation);
              return rows.some(
                (row) =>
                  !row.isCreatedByUser &&
                  row.unfinished === false &&
                  !row.error &&
                  row.content?.some(
                    (part) => part?.type === ContentTypes.TEXT && part.text === output,
                  ),
              );
            },
            { timeout: 30_000 },
          )
          .toBe(true);
        await expectIdle(context.request, auth, conversation);
        await target.goto(`/c/${conversation}`);
        await expect(messagesView(target).getByText(output, { exact: true })).toBeVisible();

        const saved = await messages(target, auth, conversation);
        const turns = saved.filter((row) => !existing.has(row.messageId));
        expect(turns).toHaveLength(2);
        const inputs = saved.filter((row) => row.isCreatedByUser && row.text === text);
        const steers = saved
          .flatMap((row) => row.content ?? [])
          .filter((part) => part?.type === ContentTypes.STEER && part.steer === text);
        expect(inputs).toHaveLength(mode === 'running' ? 0 : 1);
        expect(steers).toHaveLength(0);
        if (mode === 'start') {
          const after = await conversations(source, auth);
          expect(after.conversations.filter((row) => row.title === title)).toHaveLength(1);
        }
      } finally {
        try {
          if (gateUsed) await writeFile(gate, 'release');
          if (token) {
            const cleanup = await context.request.delete('/api/user/delete', {
              headers: { Authorization: `Bearer ${token}` },
            });
            await expect(cleanup).toBeOK();
          }
        } finally {
          await context.close();
          await Promise.all([
            rm(gate, { force: true }),
            withMongo((db) =>
              db.collection('roles').deleteOne({ name: SystemRoles.USER, tenantId }),
            ),
          ]);
        }
      }
    },
  );
}
