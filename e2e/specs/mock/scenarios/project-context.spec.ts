import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import {
  getAccessToken,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

type ProjectResponse = {
  _id?: string;
};

type ConversationResponse = {
  chatProjectId?: string | null;
};

const uniqueName = (prefix: string) => `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

function requireString(value: string | undefined, label: string): string {
  if (!value) {
    throw new Error(`Expected ${label} in API response`);
  }
  return value;
}

function conversationIdFromUrl(url: string): string {
  const conversationId = new URL(url).pathname.match(/^\/c\/([^/]+)\/?$/)?.[1];
  if (!conversationId || conversationId === 'new') {
    throw new Error(`Expected a persisted conversation URL, got ${url}`);
  }
  return decodeURIComponent(conversationId);
}

test.describe('project context scenarios', () => {
  test('project instructions reach the model on the first and a later turn @scenario:project-instructions-apply-to-first-and-later-turns', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    let projectId: string | undefined;
    let conversationId: string | undefined;
    const projectName = uniqueName('Project Context');
    const guidanceToken = `E2E_PROJECT_GUIDANCE_${randomUUID()}`;

    await page.goto('/c/new', { timeout: 10000 });
    const token = await getAccessToken(page);
    const headers = () => ({ Authorization: `Bearer ${requireString(token, 'access token')}` });
    const transcript = page.getByTestId('screenshot-target');
    const projectAssertionFailure = transcript.getByText(/E2E project context assertion failed:/);

    try {
      const created = await request.post('/api/projects', {
        headers: headers(),
        data: {
          name: projectName,
          instructions: `Always follow ${guidanceToken} when answering project questions.`,
        },
      });
      expect(created.status()).toBe(201);
      const project = (await created.json()) as ProjectResponse;
      projectId = requireString(project._id, 'project id');

      await page.goto(`/c/new?projectId=${encodeURIComponent(projectId)}`, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

      await sendMessageAndWaitForCompletion(page, `E2E_ASSERT_PROJECT_CONTEXT:${guidanceToken}`);
      await expect(
        transcript.getByText(`E2E project context assertion passed: ${guidanceToken}`),
      ).toBeVisible({ timeout: 20000 });
      await expect(projectAssertionFailure).toHaveCount(0);

      conversationId = conversationIdFromUrl(page.url());

      await sendMessageAndWaitForCompletion(page, `E2E_ASSERT_PROJECT_CONTEXT:${guidanceToken}`);
      await expect(
        transcript.getByText(`E2E project context assertion passed: ${guidanceToken}`),
      ).toHaveCount(2, { timeout: 20000 });
      await expect(projectAssertionFailure).toHaveCount(0);

      const stored = await request.get(`/api/convos/${encodeURIComponent(conversationId)}`, {
        headers: headers(),
      });
      expect(stored.status()).toBe(200);
      const conversation = (await stored.json()) as ConversationResponse;
      expect(conversation.chatProjectId).toBe(projectId);

      const conversationUrl = page.url();
      await page.reload({ timeout: 10000 });
      await expect(page).toHaveURL(conversationUrl);
      const reloaded = await request.get(`/api/convos/${encodeURIComponent(conversationId)}`, {
        headers: headers(),
      });
      expect(reloaded.status()).toBe(200);
      expect(((await reloaded.json()) as ConversationResponse).chatProjectId).toBe(projectId);
    } finally {
      const cleanup: Promise<unknown>[] = [];
      if (token && conversationId) {
        cleanup.push(
          request.delete('/api/convos', {
            headers: headers(),
            data: { arg: { conversationId } },
          }),
        );
      }
      if (token && projectId) {
        cleanup.push(
          request.delete(`/api/projects/${encodeURIComponent(projectId)}`, {
            headers: headers(),
          }),
        );
      }
      await Promise.allSettled(cleanup);
    }
  });
});
