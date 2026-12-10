import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { AgentToolResources } from 'librechat-data-provider';
import type { AgentDetail } from '../agents.helpers';
import type { User } from '../../../types';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  fetchJson,
  getAccessToken,
  requestJson,
  uniqueName,
} from '../helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';

/**
 * Duplicating an agent must retain every agent-scoped tool_resources partition
 * (execute_code, file_search, image_edit, context) for files owned by the
 * cloning user, while still pruning file references the cloner does not own.
 */

type AgentWithResources = AgentDetail & {
  tool_resources?: AgentToolResources;
};

type DuplicateResponse = {
  agent: AgentWithResources;
};

type Member = {
  user: User;
  id: string;
  context: BrowserContext;
  page: Page;
};

async function createAgent(page: Page, prefix: string): Promise<AgentWithResources> {
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentWithResources>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName(prefix),
      instructions: 'Answer briefly.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
      tools: ['execute_code', 'file_search'],
    },
  });
  expect(agent.id).toMatch(/^agent_/);
  return agent;
}

async function uploadAgentFile(
  page: Page,
  agentId: string,
  toolResource: 'execute_code' | 'context',
  filename: string,
): Promise<string> {
  const token = await getAccessToken(page);
  const fileId = randomUUID();
  const response = await page.request.post('/api/files', {
    headers: { Authorization: `Bearer ${token}` },
    multipart: {
      endpoint: 'agents',
      agent_id: agentId,
      tool_resource: toolResource,
      file_id: fileId,
      file: { name: filename, mimeType: 'text/plain', buffer: Buffer.from('ROWS = 3\n') },
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = (await response.json()) as { file_id?: string };
  expect(body.file_id).toBeTruthy();
  return body.file_id ?? fileId;
}

async function signInMember(browser: Browser, baseURL: string): Promise<Member> {
  const user: User = {
    name: 'Agent Duplicate Member',
    email: `agent-dup-${randomUUID().slice(0, 8)}@example.com`,
    password: `Pw-${randomUUID()}`,
  };
  const context = await browser.newContext({ storageState: undefined, baseURL });
  const registered = await context.request.post('/api/auth/register', {
    data: {
      email: user.email,
      name: user.name,
      password: user.password,
      confirm_password: user.password,
    },
  });
  expect(registered.ok(), await registered.text()).toBeTruthy();
  const page = await context.newPage();
  await page.goto('/login', { timeout: 10000 });
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByTestId('login-button').click();
  await page.waitForURL(/\/c\/new/, { timeout: 10000 });
  const record = await withMongo((db) => db.collection('users').findOne({ email: user.email }));
  if (!record) {
    throw new Error(`E2E seed: member "${user.email}" not found`);
  }
  return { user, id: record._id.toString(), context, page };
}

test.describe('agent duplication tool_resources', () => {
  test('duplicating an agent preserves execute_code, file_search, image_edit, and context file_ids @scenario:duplicate-agent-preserves-tool-resources', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const token = await getAccessToken(page);
    const source = await createAgent(page, 'E2E Duplicate Source');
    let duplicateId: string | undefined;

    try {
      const codeFileId = await uploadAgentFile(
        page,
        source.id,
        'execute_code',
        `${uniqueName('code')}.txt`,
      );
      const contextFileId = await uploadAgentFile(
        page,
        source.id,
        'context',
        `${uniqueName('context')}.txt`,
      );

      await requestJson<AgentWithResources>(page, {
        path: `/api/agents/${encodeURIComponent(source.id)}`,
        token,
        method: 'PATCH',
        body: {
          tool_resources: {
            execute_code: { file_ids: [codeFileId] },
            file_search: { file_ids: [contextFileId] },
            image_edit: { file_ids: [contextFileId] },
            context: { file_ids: [contextFileId] },
          },
        },
      });

      const duplicated = await requestJson<DuplicateResponse>(page, {
        path: `/api/agents/${encodeURIComponent(source.id)}/duplicate`,
        token,
        method: 'POST',
      });
      duplicateId = duplicated.agent.id;
      expect(duplicateId).not.toBe(source.id);

      const expanded = await fetchJson<AgentWithResources>(
        page,
        `/api/agents/${encodeURIComponent(duplicateId)}/expanded`,
        token,
      );
      expect(expanded.tool_resources?.execute_code?.file_ids).toEqual([codeFileId]);
      expect(expanded.tool_resources?.file_search?.file_ids).toEqual([contextFileId]);
      expect(expanded.tool_resources?.image_edit?.file_ids).toEqual([contextFileId]);
      expect(expanded.tool_resources?.context?.file_ids).toEqual([contextFileId]);
    } finally {
      await cleanupAgent(page, duplicateId).catch(() => undefined);
      await cleanupAgent(page, source.id).catch(() => undefined);
    }
  });

  test('duplicating another user agent prunes unowned execute_code files while keeping the source intact @scenario:duplicate-agent-prunes-unowned-tool-resource-files', async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const ownerToken = await getAccessToken(page);
    const source = await createAgent(page, 'E2E Shared Duplicate Source');
    const sourceRecord = await withMongo((db) =>
      db.collection('agents').findOne({ id: source.id }),
    );
    if (!sourceRecord) {
      throw new Error(`E2E seed: agent "${source.id}" not found`);
    }

    let member: Member | undefined;
    let duplicateId: string | undefined;

    try {
      const ownerCodeFileId = await uploadAgentFile(
        page,
        source.id,
        'execute_code',
        `${uniqueName('owner-code')}.txt`,
      );

      member = await signInMember(browser, baseURL ?? new URL(page.url()).origin);
      const memberToken = await getAccessToken(member.page);

      await requestJson<unknown>(page, {
        path: `/api/permissions/agent/${sourceRecord._id.toString()}`,
        token: ownerToken,
        method: 'PUT',
        body: {
          updated: [
            {
              type: 'user',
              id: member.id,
              name: member.user.name,
              email: member.user.email,
              source: 'local',
              accessRoleId: 'agent_editor',
            },
          ],
          removed: [],
        },
      });

      const duplicated = await requestJson<DuplicateResponse>(member.page, {
        path: `/api/agents/${encodeURIComponent(source.id)}/duplicate`,
        token: memberToken,
        method: 'POST',
      });
      duplicateId = duplicated.agent.id;
      expect(duplicateId).not.toBe(source.id);

      const expandedDuplicate = await fetchJson<AgentWithResources>(
        member.page,
        `/api/agents/${encodeURIComponent(duplicateId)}/expanded`,
        memberToken,
      );
      expect(expandedDuplicate.tool_resources?.execute_code?.file_ids ?? []).toEqual([]);

      const expandedSource = await fetchJson<AgentWithResources>(
        page,
        `/api/agents/${encodeURIComponent(source.id)}/expanded`,
        ownerToken,
      );
      expect(expandedSource.tool_resources?.execute_code?.file_ids).toEqual([ownerCodeFileId]);
    } finally {
      if (member && duplicateId) {
        await cleanupAgent(member.page, duplicateId).catch(() => undefined);
      }
      await cleanupAgent(page, source.id).catch(() => undefined);
      if (member) {
        await member.context.close().catch(() => undefined);
        await cleanupUser(member.user).catch(() => undefined);
      }
    }
  });
});
