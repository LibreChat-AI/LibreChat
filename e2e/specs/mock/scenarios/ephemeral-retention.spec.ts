import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  cleanupAgent,
  closeMobileDrawer,
  openAgentBuilder,
  uniqueAgentName,
} from '../agents.helpers';
import { getE2EUser } from '../../../setup/user';
import { loginAdmin, requestResult } from '../content-filters.helpers';
import { deleteConversations, deleteMessagesByConversation, withMongo } from '../db';
import { openSettings } from './ui-scale.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  mockReply,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

/**
 * `retentionMode: "ephemeral"` is administrator state, so every scenario sets it as a
 * stored config override for the signed-in user and clears it afterwards. The default
 * mode is exercised by leaving the override off, which is what proves the feature is
 * opt-in rather than a change to how LibreChat saves chats today. The archive scenario for
 * `retentionMode: "all"` passes its own override.
 */

const userEmail = getE2EUser().email;
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const cleanupConversationIds: string[] = [];
const cleanupTags: string[] = [];

type StoredConversation = {
  conversationId: string;
  isArchived?: boolean;
  isTemporary?: boolean;
  expiredAt?: Date | null;
  tags?: string[];
};

type StoredMessage = StoredConversation & { messageId: string };

async function resolveUserId(): Promise<string> {
  return withMongo(async (db) => {
    const user = await db.collection('users').findOne({ email: userEmail });
    if (!user) {
      throw new Error(`E2E seed: user "${userEmail}" not found`);
    }
    return user._id.toString();
  });
}

async function setRetentionMode(
  request: APIRequestContext,
  token: string,
  userId: string,
  retention: Record<string, unknown> = { retentionMode: 'ephemeral', temporaryChatRetention: 1 },
): Promise<void> {
  const result = await requestResult(request, {
    path: `/api/admin/config/user/${encodeURIComponent(userId)}`,
    token,
    method: 'PUT',
    data: {
      overrides: { interface: retention },
      priority: 50,
    },
  });
  expect(result.ok, `Expected the retention override to be stored: ${result.text}`).toBe(true);
}

async function clearRetentionMode(
  request: APIRequestContext,
  token: string,
  userId: string,
): Promise<void> {
  await requestResult(request, {
    path: `/api/admin/config/user/${encodeURIComponent(userId)}`,
    token,
    method: 'DELETE',
  });
}

async function seedPermanentConversation(
  userId: string,
  messages: Record<string, unknown>[],
  conversationFields: Record<string, unknown> = {},
): Promise<string> {
  const conversationId = randomUUID();
  cleanupConversationIds.push(conversationId);
  await withMongo(async (db) => {
    const now = new Date();
    await db.collection('conversations').insertOne({
      conversationId,
      title: 'Permanent chat',
      user: userId,
      endpoint: 'Mock Provider A',
      model: 'mock-model-a',
      isArchived: false,
      isTemporary: false,
      createdAt: now,
      updatedAt: now,
      __v: 0,
      ...conversationFields,
    });
    await db.collection('messages').insertMany(
      messages.map((message, index) => ({
        conversationId,
        user: userId,
        endpoint: 'Mock Provider A',
        model: 'mock-model-a',
        error: false,
        unfinished: false,
        isTemporary: false,
        createdAt: new Date(now.getTime() + index * 1000),
        updatedAt: new Date(now.getTime() + index * 1000),
        __v: 0,
        ...message,
      })),
    );
  });
  return conversationId;
}

async function readConversation(conversationId: string): Promise<StoredConversation | null> {
  return withMongo(
    async (db) =>
      (await db
        .collection('conversations')
        .findOne({ conversationId })) as StoredConversation | null,
  );
}

async function readMessages(conversationId: string): Promise<StoredMessage[]> {
  return withMongo(
    async (db) =>
      (await db
        .collection('messages')
        .find({ conversationId })
        .toArray()) as unknown as StoredMessage[],
  );
}

function expectForcedTemporary(row: StoredConversation | StoredMessage | null): void {
  expect(row, 'Expected the row to still exist').not.toBeNull();
  expect(row?.isTemporary).toBe(true);
  expect(row?.expiredAt).toBeInstanceOf(Date);
}

async function startMockChat(page: Page): Promise<void> {
  await page.goto(NEW_CHAT_PATH);
  await mockReply(page);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
}

function uniqueTag(): string {
  const tag = `retention-${randomUUID().slice(0, 8)}`;
  cleanupTags.push(tag);
  return tag;
}

function seedQuestion(text: string): Record<string, unknown>[] {
  return [{ messageId: randomUUID(), parentMessageId: NO_PARENT, isCreatedByUser: true, text }];
}

/** Bookmarks through the tags API, which is what counts the chat toward the bookmark. */
async function bookmark(
  request: APIRequestContext,
  token: string,
  conversationId: string,
  tag: string,
): Promise<void> {
  const result = await requestResult(request, {
    path: `/api/tags/convo/${encodeURIComponent(conversationId)}`,
    token,
    method: 'PUT',
    data: { tags: [tag] },
  });
  expect(result.ok, `Expected the bookmark to be stored: ${result.text}`).toBe(true);
}

/** The count the bookmark list (and the sidebar's Bookmarks filter) shows. */
async function bookmarkCount(
  request: APIRequestContext,
  token: string,
  tag: string,
): Promise<number | undefined> {
  const result = await requestResult(request, { path: '/api/tags', token });
  expect(result.ok, `Expected the bookmarks to load: ${result.text}`).toBe(true);
  return (result.body as Array<{ tag: string; count: number }>).find((row) => row.tag === tag)
    ?.count;
}

/** The chats the sidebar lists when filtered by the bookmark. */
async function bookmarkedChats(
  request: APIRequestContext,
  token: string,
  tag: string,
): Promise<string[]> {
  const result = await requestResult(request, {
    path: `/api/convos?limit=25&tags=${encodeURIComponent(tag)}`,
    token,
  });
  expect(result.ok, `Expected the filtered chats to load: ${result.text}`).toBe(true);
  const { conversations = [] } = result.body as {
    conversations?: Array<{ conversationId: string }>;
  };
  return conversations.map((conversation) => conversation.conversationId);
}

/** Two visible chats share the bookmark, so a second release would show as a count of 0. */
async function seedBookmarkedPair(
  request: APIRequestContext,
  token: string,
  userId: string,
  tag: string,
): Promise<{ conversationId: string; otherId: string }> {
  const conversationId = await seedPermanentConversation(
    userId,
    seedQuestion('Bookmarked before ephemeral'),
  );
  const otherId = await seedPermanentConversation(userId, seedQuestion('Also bookmarked'));
  await bookmark(request, token, conversationId, tag);
  await bookmark(request, token, otherId, tag);
  expect(await bookmarkCount(request, token, tag)).toBe(2);
  return { conversationId, otherId };
}

async function expectBookmarkReleased(
  request: APIRequestContext,
  token: string,
  { conversationId, otherId, tag }: { conversationId: string; otherId: string; tag: string },
): Promise<void> {
  const converted = await readConversation(conversationId);
  expectForcedTemporary(converted);
  expect(converted?.tags ?? [], 'a hidden chat must not keep its bookmark').toEqual([]);
  expect(
    await bookmarkCount(request, token, tag),
    'the bookmark counts only the chat it still lists',
  ).toBe(1);
  expect(await bookmarkedChats(request, token, tag)).toEqual([otherId]);
}

/** A stored Responses API record of the chat, which has to expire with it. */
async function seedStoredResponse(userId: string, conversationId: string): Promise<void> {
  await withMongo((db) =>
    db.collection('storedresponses').insertOne({
      userId,
      conversationId,
      responseId: randomUUID(),
      requestKey: randomUUID(),
      fingerprint: 'e2e-retention',
      agentId: 'agent-mock-a',
      requestJSON: '{}',
      responseJSON: '{}',
      parentMessageId: NO_PARENT,
      status: 'completed',
      revision: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
}

async function readStoredResponse(conversationId: string): Promise<{ expiredAt?: Date } | null> {
  return withMongo((db) => db.collection('storedresponses').findOne({ conversationId }));
}

/** The chats the Archived chats view lists. */
async function archivedChats(request: APIRequestContext, token: string): Promise<string[]> {
  const result = await requestResult(request, {
    path: '/api/convos?isArchived=true&limit=100',
    token,
  });
  expect(result.ok, `Expected the archived chats to load: ${result.text}`).toBe(true);
  const { conversations = [] } = result.body as {
    conversations?: Array<{ conversationId: string }>;
  };
  return conversations.map((conversation) => conversation.conversationId);
}

async function archiveAll(request: APIRequestContext, token: string): Promise<void> {
  const result = await requestResult(request, {
    path: '/api/convos/archive/all',
    token,
    method: 'POST',
  });
  expect(result.ok, `Expected archiving all chats to succeed: ${result.text}`).toBe(true);
}

/** Settings > Data & Privacy > Archive all chats, up to its confirmation. */
async function openArchiveAllDialog(page: Page): Promise<Locator> {
  await page.goto(NEW_CHAT_PATH);
  await openSettings(page);
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'Data & Privacy' }).click();
  await settings.getByRole('button', { name: 'Archive all chats' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm Archive' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function confirmArchiveAll(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('All chats archived', { exact: true })).toBeVisible();
}

test.afterEach(async () => {
  const tags = cleanupTags.splice(0);
  if (tags.length > 0) {
    await withMongo((db) => db.collection('conversationtags').deleteMany({ tag: { $in: tags } }));
  }
  const conversationIds = cleanupConversationIds.splice(0);
  if (conversationIds.length === 0) {
    return;
  }
  await withMongo((db) =>
    db.collection('storedresponses').deleteMany({ conversationId: { $in: conversationIds } }),
  );
  await deleteMessagesByConversation(conversationIds);
  await deleteConversations(conversationIds);
});

test.describe('ephemeral retention', () => {
  let workerToken: string | undefined;
  let token: string;
  let userId: string;

  /** One login per worker: a login per test across three projects exhausts the login limiter. */
  test.beforeEach(async ({ request }) => {
    workerToken ??= await loginAdmin(request);
    token = workerToken;
    userId = await resolveUserId();
  });

  test.afterEach(async ({ request }) => {
    await clearRetentionMode(request, token, userId);
  });

  test('a new chat is saved temporary and stays out of history @scenario:a-new-chat-is-saved-temporary-under-ephemeral-retention', async ({
    page,
    request,
  }) => {
    await setRetentionMode(request, token, userId);
    await startMockChat(page);

    const response = await sendMessageAndWaitForCompletion(page, 'Forced temporary turn');
    const conversationId = ((await response.json()) as { conversationId?: string }).conversationId;
    expect(conversationId, 'the turn must identify its conversation').toBeTruthy();
    cleanupConversationIds.push(conversationId as string);

    expectForcedTemporary(await readConversation(conversationId as string));
    const messages = await readMessages(conversationId as string);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expectForcedTemporary(message);
    }

    const history = await requestResult(request, { path: '/api/convos?limit=25', token });
    expect(history.text).not.toContain(conversationId as string);
  });

  test('resuming a chat after enabling ephemeral converts its parent @scenario:resuming-a-chat-after-enabling-ephemeral-converts-its-parent', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    let agentId: string | undefined;
    try {
      await page.goto(NEW_CHAT_PATH);
      const userToken = await getAccessToken(page);
      await expect(async () => {
        const tools = await requestJson<{
          servers?: Record<string, { tools?: Array<{ pluginKey: string }> }>;
        }>(page, { path: '/api/mcp/tools', token: userToken });
        expect(tools.servers?.['e2e-memory']?.tools).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ pluginKey: 'approval_probe_mcp_e2e-memory' }),
          ]),
        );
      }).toPass({ timeout: 30000 });
      const agentName = uniqueAgentName('Retention resume');
      const agent = await requestJson<AgentDetail>(page, {
        path: '/api/agents',
        token: userToken,
        method: 'POST',
        body: {
          name: agentName,
          instructions: 'Use the requested approval probe tools and report their results.',
          provider: MOCK_ENDPOINTS[0].label,
          model: MOCK_ENDPOINTS[0].model,
          tools: ['sys__server__sys_mcp_e2e-memory', 'approval_probe_mcp_e2e-memory'],
        },
      });
      agentId = agent.id;
      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agentName }).click();
      await form.getByRole('button', { name: 'Select Agent' }).click();
      await closeMobileDrawer(page);

      const response = await sendMessage(page, `E2E_TOOL_APPROVAL:retention-${randomUUID()}`);
      expect(response.ok()).toBe(true);
      await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });
      await expect(messagesView(page).getByTestId('tool-approval').first()).toBeVisible({
        timeout: 30000,
      });
      const conversationId = new URL(page.url()).pathname.replace('/c/', '');
      cleanupConversationIds.push(conversationId);
      expect((await readConversation(conversationId))?.isTemporary).not.toBe(true);

      await setRetentionMode(request, token, userId);
      await page.reload();
      const panel = page.locator('#pending-tool-approval-panel');
      await expect(panel).toBeVisible({ timeout: 30000 });
      await panel.getByRole('button', { name: 'Collapse', exact: true }).click();
      const card = messagesView(page).getByTestId('tool-approval').first();
      await card.getByRole('button', { name: 'Approve', exact: true }).click();
      await card.getByRole('button', { name: 'Submit', exact: true }).click();
      await expect(
        messagesView(page)
          .getByText(/^E2E approval outcomes:/)
          .last(),
      ).toBeVisible({
        timeout: 30000,
      });

      /** The resume converts the conversation before the turn runs and saves the response
       *  after its text streams, so wait on the response row, not on the conversation. */
      await expect(async () => {
        const parent = await readConversation(conversationId);
        expectForcedTemporary(parent);
        const storedMessages = await readMessages(conversationId);
        expect(storedMessages.length).toBeGreaterThanOrEqual(2);
        for (const message of storedMessages) {
          expectForcedTemporary(message);
          expect(message.expiredAt).toEqual(parent?.expiredAt);
        }
      }).toPass({ timeout: 10000 });
      const history = await requestResult(request, { path: '/api/convos?limit=25', token });
      expect(history.ok).toBe(true);
      expect(history.text).not.toContain(conversationId);
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('Assistant chats are forced temporary @scenario:assistant-chats-are-forced-temporary', async ({
    request,
  }) => {
    await setRetentionMode(request, token, userId);
    const created = await requestResult(request, {
      path: '/api/assistants/v2',
      token,
      method: 'POST',
      data: {
        endpoint: 'assistants',
        model: 'gpt-4o-mini',
        name: `Retention Assistant ${randomUUID()}`,
        instructions: 'Answer the user briefly.',
        tools: [],
      },
    });
    expect(created.ok, created.text).toBe(true);
    const assistantId = (created.body as { id: string }).id;
    expect(assistantId).toBeTruthy();
    try {
      const messageId = randomUUID();
      const result = await requestResult(request, {
        path: '/api/assistants/v2/chat',
        token,
        method: 'POST',
        data: {
          text: 'E2E_REPLY:temporary Assistant reply',
          sender: 'User',
          clientTimestamp: new Date().toISOString(),
          isCreatedByUser: true,
          parentMessageId: NO_PARENT,
          conversationId: null,
          messageId,
          responseMessageId: `${messageId}_response`,
          endpoint: 'assistants',
          endpointType: 'assistants',
          model: 'gpt-4o-mini',
          assistant_id: assistantId,
          files: [],
          isTemporary: false,
          isRegenerate: false,
          error: false,
        },
      });
      expect(result.ok, result.text).toBe(true);
      expect(result.text).toContain('"final":true');
      expect(result.text).not.toContain('event: error');
      const conversationId = result.text.match(/"conversationId":"([^"]+)"/)?.[1];
      if (!conversationId) {
        throw new Error('Assistant completion did not identify its conversation');
      }
      cleanupConversationIds.push(conversationId);
      expectForcedTemporary(await readConversation(conversationId));
      const messages = await readMessages(conversationId);
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expectForcedTemporary(message);
      }
      const history = await requestResult(request, { path: '/api/convos?limit=25', token });
      expect(history.ok).toBe(true);
      expect(history.text).not.toContain(conversationId);
    } finally {
      await requestResult(request, {
        path: `/api/assistants/v2/${encodeURIComponent(assistantId)}?endpoint=assistants&model=gpt-4o-mini`,
        token,
        method: 'DELETE',
        data: { endpoint: 'assistants' },
      });
    }
  });

  test('the temporary toggle is locked on @scenario:the-temporary-toggle-is-locked-on-under-ephemeral-retention', async ({
    page,
    request,
  }) => {
    await setRetentionMode(request, token, userId);
    await startMockChat(page);

    /** The header collapses its secondary actions into the overflow menu below `md`,
     *  so the enforced control a narrow viewport offers is the menu's checkbox item
     *  while a wide one offers the toggle. Both carry the same locked contract. */
    if ((page.viewportSize()?.width ?? 0) < 768) {
      await page.locator('#header-menu-button').click();
      const item = page.getByRole('menuitemcheckbox', { name: /administrator/i });
      await expect(item).toHaveAttribute('aria-checked', 'true');
      await expect(item).toHaveAttribute('aria-disabled', 'true');
      await item.click({ force: true });
      await expect(item).toHaveAttribute('aria-checked', 'true');
      return;
    }

    const toggle = page.getByRole('button', { name: /administrator/i });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');

    /** aria-disabled keeps the control focusable and announced, which also makes
     *  Playwright treat it as not actionable, so the click has to be forced to
     *  prove the handler refuses it rather than that the element is unreachable. */
    await toggle.focus();
    await expect(toggle, 'an enforced control stays reachable by keyboard').toBeFocused();

    await toggle.click({ force: true });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  test('editing a message converts the chat holding it @scenario:editing-a-message-converts-its-pre-existing-chat', async ({
    request,
  }) => {
    const messageId = randomUUID();
    const conversationId = await seedPermanentConversation(userId, [
      {
        messageId,
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        text: 'Original question',
      },
      {
        messageId: randomUUID(),
        parentMessageId: messageId,
        isCreatedByUser: false,
        text: 'Untouched reply',
      },
    ]);

    await setRetentionMode(request, token, userId);
    const edit = await requestResult(request, {
      path: `/api/messages/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}`,
      token,
      method: 'PUT',
      data: { text: 'Edited question', model: 'mock-model-a' },
    });
    expect(edit.ok, `Expected the edit to succeed: ${edit.text}`).toBe(true);

    const parent = await readConversation(conversationId);
    expectForcedTemporary(parent);
    const messages = await readMessages(conversationId);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expectForcedTemporary(message);
      expect(message.expiredAt).toEqual(parent?.expiredAt);
    }
  });

  test('archiving a chat converts a chat saved before the mode @scenario:archiving-a-chat-converts-a-pre-existing-chat', async ({
    request,
  }) => {
    const conversationId = await seedPermanentConversation(userId, [
      {
        messageId: randomUUID(),
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        text: 'Question saved before ephemeral',
      },
    ]);

    await setRetentionMode(request, token, userId);
    const archive = await requestResult(request, {
      path: '/api/convos/archive',
      token,
      method: 'POST',
      data: { arg: { conversationId, isArchived: true } },
    });
    expect(archive.ok, `Expected the archive to succeed: ${archive.text}`).toBe(true);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expectForcedTemporary(stored);
  });

  test('archiving a converted chat again keeps its deadline @scenario:archiving-a-converted-chat-again-keeps-its-deadline', async ({
    request,
  }) => {
    const conversationId = await seedPermanentConversation(userId, [
      {
        messageId: randomUUID(),
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        text: 'Question saved before ephemeral',
      },
    ]);
    await setRetentionMode(request, token, userId);
    const setArchived = (isArchived: boolean) =>
      requestResult(request, {
        path: '/api/convos/archive',
        token,
        method: 'POST',
        data: { arg: { conversationId, isArchived } },
      });

    const first = await setArchived(true);
    expect(first.ok, `Expected the archive to succeed: ${first.text}`).toBe(true);
    const converted = await readConversation(conversationId);
    expectForcedTemporary(converted);

    /** From the second request on, the access check trusts its cached marker and reads nothing,
     *  so the save has to find the deadline itself rather than open a new window. */
    for (const isArchived of [false, true]) {
      const again = await setArchived(isArchived);
      expect(again.ok, `Expected the request to succeed: ${again.text}`).toBe(true);
      const stored = await readConversation(conversationId);
      expect(stored?.isArchived).toBe(isArchived);
      expect(stored?.expiredAt, 'a repeated request must not extend the deadline').toEqual(
        converted?.expiredAt,
      );
    }
  });

  test('archiving a chat gives a chat saved before all-data retention its deadline @scenario:archiving-a-chat-gives-a-pre-existing-chat-its-deadline', async ({
    request,
  }) => {
    const generalChatRetention = 2160;
    const conversationId = await seedPermanentConversation(userId, [
      {
        messageId: randomUUID(),
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        text: 'Question saved before all-data retention',
      },
    ]);

    await setRetentionMode(request, token, userId, {
      retentionMode: 'all',
      temporaryChatRetention: 1,
      generalChatRetention,
    });
    const archive = await requestResult(request, {
      path: '/api/convos/archive',
      token,
      method: 'POST',
      data: { arg: { conversationId, isArchived: true } },
    });
    expect(archive.ok, `Expected the archive to succeed: ${archive.text}`).toBe(true);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expect(stored?.isTemporary, 'all-data retention keeps the chat permanent').toBe(false);
    const deadline = stored?.expiredAt;
    expect(deadline, 'the chat is given the general-chat deadline').toBeInstanceOf(Date);
    const hoursLeft = ((deadline?.getTime() ?? 0) - Date.now()) / 3600000;
    expect(hoursLeft).toBeGreaterThan(generalChatRetention - 1);
    expect(hoursLeft).toBeLessThanOrEqual(generalChatRetention);
  });

  test('archiving all chats converts the chats saved before the mode @scenario:archiving-all-chats-under-ephemeral-converts-pre-existing-chats', async ({
    page,
    request,
  }) => {
    const conversationId = await seedPermanentConversation(
      userId,
      seedQuestion('Saved before ephemeral'),
    );
    await seedStoredResponse(userId, conversationId);
    await setRetentionMode(request, token, userId);

    const dialog = await openArchiveAllDialog(page);
    await expect(
      dialog.getByText(
        'Are you sure you want to archive all chats? Temporary Chat is enabled for all chats by your administrator, so they will not appear under Archived chats and will be deleted automatically.',
      ),
    ).toBeVisible();
    await confirmArchiveAll(page, dialog);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expectForcedTemporary(stored);
    expect(await archivedChats(request, token), 'a temporary chat is in no list').not.toContain(
      conversationId,
    );
    expect(
      (await readStoredResponse(conversationId))?.expiredAt,
      'stored responses expire with their chat',
    ).toEqual(stored?.expiredAt);
  });

  test('archiving all chats releases the bookmarks of the chats it converts @scenario:archiving-all-chats-under-ephemeral-releases-bookmarks-once', async ({
    request,
  }) => {
    const tag = uniqueTag();
    const conversationId = await seedPermanentConversation(
      userId,
      seedQuestion('Bookmarked before ephemeral'),
    );
    /** Already archived, so the sweep leaves it and its bookmark alone: releasing the converted
     *  chat's bookmark twice would show as a count of 0. */
    const archivedId = await seedPermanentConversation(
      userId,
      seedQuestion('Archived and bookmarked'),
      { isArchived: true },
    );
    await bookmark(request, token, conversationId, tag);
    await bookmark(request, token, archivedId, tag);
    expect(await bookmarkCount(request, token, tag)).toBe(2);

    await setRetentionMode(request, token, userId);
    await archiveAll(request, token);

    const converted = await readConversation(conversationId);
    expect(converted?.isArchived).toBe(true);
    expectForcedTemporary(converted);
    expect(converted?.tags ?? [], 'a hidden chat must not keep its bookmark').toEqual([]);
    expect(await bookmarkCount(request, token, tag)).toBe(1);
    expect((await readConversation(archivedId))?.tags).toEqual([tag]);
  });

  test('archiving all chats keeps the deadline a chat already holds @scenario:archiving-all-chats-under-ephemeral-keeps-a-stored-deadline', async ({
    request,
  }) => {
    /** A deadline from an earlier all-data mode; converting the chat must not open a new window. */
    const held = new Date(Date.now() + 48 * 3600000);
    const conversationId = await seedPermanentConversation(
      userId,
      seedQuestion('Saved under all-data retention'),
      { expiredAt: held },
    );

    await setRetentionMode(request, token, userId);
    await archiveAll(request, token);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expect(stored?.isTemporary).toBe(true);
    expect(stored?.expiredAt).toEqual(held);
  });

  test('archiving all chats gives the chats saved before all-data retention their deadline @scenario:archiving-all-chats-under-all-retention-gives-pre-existing-chats-their-deadline', async ({
    request,
  }) => {
    const generalChatRetention = 2160;
    const conversationId = await seedPermanentConversation(
      userId,
      seedQuestion('Saved before all-data retention'),
    );
    const held = new Date(Date.now() + 48 * 3600000);
    const holdingId = await seedPermanentConversation(
      userId,
      seedQuestion('Already holds a deadline'),
      { expiredAt: held },
    );
    await seedStoredResponse(userId, conversationId);

    await setRetentionMode(request, token, userId, {
      retentionMode: 'all',
      temporaryChatRetention: 1,
      generalChatRetention,
    });
    await archiveAll(request, token);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expect(stored?.isTemporary, 'all-data retention keeps the chat permanent').toBe(false);
    const hoursLeft = ((stored?.expiredAt?.getTime() ?? 0) - Date.now()) / 3600000;
    expect(hoursLeft).toBeGreaterThan(generalChatRetention - 1);
    expect(hoursLeft).toBeLessThanOrEqual(generalChatRetention);
    expect((await readStoredResponse(conversationId))?.expiredAt).toEqual(stored?.expiredAt);
    expect((await readConversation(holdingId))?.expiredAt).toEqual(held);
    expect(await archivedChats(request, token)).toEqual(
      expect.arrayContaining([conversationId, holdingId]),
    );
  });

  test('archiving all chats keeps chats permanent under the default retention mode @scenario:archiving-all-chats-keeps-chats-permanent-under-the-default-retention-mode', async ({
    page,
    request,
  }) => {
    const conversationId = await seedPermanentConversation(
      userId,
      seedQuestion('Saved under the default mode'),
    );

    const dialog = await openArchiveAllDialog(page);
    await expect(
      dialog.getByText(
        'Are you sure you want to archive all chats? They will be moved out of your chat list and remain available under Archived chats.',
      ),
    ).toBeVisible();
    await confirmArchiveAll(page, dialog);

    const stored = await readConversation(conversationId);
    expect(stored?.isArchived).toBe(true);
    expect(stored?.isTemporary ?? false).toBe(false);
    expect(stored?.expiredAt ?? null).toBeNull();
    expect(await archivedChats(request, token)).toContain(conversationId);
  });

  test('branching a response converts the chat holding it @scenario:branching-a-response-converts-its-pre-existing-chat', async ({
    request,
  }) => {
    const messageId = randomUUID();
    const agentId = 'agent-mock-a';
    const conversationId = await seedPermanentConversation(userId, [
      {
        messageId,
        parentMessageId: NO_PARENT,
        isCreatedByUser: false,
        text: 'Parallel answer',
        content: [
          { type: 'text', text: 'First agent answer', agentId },
          { type: 'text', text: 'Second agent answer', agentId: 'agent-mock-b' },
        ],
      },
    ]);

    await setRetentionMode(request, token, userId);
    const branch = await requestResult(request, {
      path: '/api/messages/branch',
      token,
      method: 'POST',
      data: { messageId, agentId },
    });
    expect(branch.ok, `Expected the branch to be created: ${branch.text}`).toBe(true);

    expectForcedTemporary(await readConversation(conversationId));
  });

  test('a duplicated chat is temporary and adds no bookmark counts @scenario:a-duplicated-chat-is-forced-temporary-without-bookmark-counts', async ({
    request,
  }) => {
    const tag = `retention-${randomUUID().slice(0, 8)}`;
    const conversationId = await seedPermanentConversation(
      userId,
      [
        {
          messageId: randomUUID(),
          parentMessageId: NO_PARENT,
          isCreatedByUser: true,
          text: 'Bookmarked question',
        },
      ],
      { tags: [tag] },
    );
    await withMongo(async (db) => {
      await db
        .collection('conversationtags')
        .insertOne({ user: userId, tag, count: 1, position: 0, __v: 0 });
    });

    await setRetentionMode(request, token, userId);
    const duplicate = await requestResult(request, {
      path: '/api/convos/duplicate',
      token,
      method: 'POST',
      data: { conversationId, title: 'Duplicated chat' },
    });
    expect(duplicate.ok, `Expected the duplicate to succeed: ${duplicate.text}`).toBe(true);
    const duplicatedId = (duplicate.body as { conversation?: { conversationId?: string } })
      ?.conversation?.conversationId;
    expect(duplicatedId, 'the duplicate must identify its conversation').toBeTruthy();
    cleanupConversationIds.push(duplicatedId as string);

    const duplicated = await readConversation(duplicatedId as string);
    expectForcedTemporary(duplicated);
    expect(duplicated?.tags ?? [], 'a hidden copy must not store uncounted tags').toEqual([]);

    const tagRow = await withMongo(async (db) =>
      db.collection('conversationtags').findOne({ user: userId, tag }),
    );
    expect(tagRow?.count, 'a hidden chat must not raise its bookmark count').toBe(1);

    await withMongo(async (db) => {
      await db.collection('conversationtags').deleteOne({ user: userId, tag });
    });
  });

  test('renaming a bookmarked chat releases its bookmark @scenario:renaming-a-bookmarked-chat-under-ephemeral-releases-its-bookmark', async ({
    request,
  }) => {
    const tag = uniqueTag();
    const { conversationId, otherId } = await seedBookmarkedPair(request, token, userId, tag);

    await setRetentionMode(request, token, userId);
    const rename = await requestResult(request, {
      path: '/api/convos/update',
      token,
      method: 'POST',
      data: { arg: { conversationId, title: 'Renamed under ephemeral' } },
    });
    expect(rename.ok, `Expected the rename to succeed: ${rename.text}`).toBe(true);

    await expectBookmarkReleased(request, token, { conversationId, otherId, tag });
  });

  test('archiving a bookmarked chat releases its bookmark @scenario:archiving-a-bookmarked-chat-under-ephemeral-releases-its-bookmark', async ({
    request,
  }) => {
    const tag = uniqueTag();
    const { conversationId, otherId } = await seedBookmarkedPair(request, token, userId, tag);

    await setRetentionMode(request, token, userId);
    const archive = await requestResult(request, {
      path: '/api/convos/archive',
      token,
      method: 'POST',
      data: { arg: { conversationId, isArchived: true } },
    });
    expect(archive.ok, `Expected the archive to succeed: ${archive.text}`).toBe(true);

    expect((await readConversation(conversationId))?.isArchived).toBe(true);
    await expectBookmarkReleased(request, token, { conversationId, otherId, tag });
  });

  test('sending a message in a bookmarked chat releases its bookmark @scenario:a-turn-in-a-bookmarked-chat-under-ephemeral-releases-its-bookmark', async ({
    page,
    request,
  }) => {
    test.setTimeout(90000);
    const tag = uniqueTag();
    await startMockChat(page);
    const first = await sendMessageAndWaitForCompletion(page, 'Saved before ephemeral');
    const conversationId = ((await first.json()) as { conversationId?: string }).conversationId;
    expect(conversationId, 'the turn must identify its conversation').toBeTruthy();
    cleanupConversationIds.push(conversationId as string);
    const otherId = await seedPermanentConversation(userId, seedQuestion('Also bookmarked'));
    await bookmark(request, token, conversationId as string, tag);
    await bookmark(request, token, otherId, tag);
    expect(await bookmarkCount(request, token, tag)).toBe(2);

    await setRetentionMode(request, token, userId);
    await page.reload();
    await sendMessageAndWaitForCompletion(page, 'Sent under ephemeral');

    await expectBookmarkReleased(request, token, {
      conversationId: conversationId as string,
      otherId,
      tag,
    });
  });

  test('deleting a converted chat keeps the count of the chats still bookmarked @scenario:deleting-a-converted-chat-keeps-other-chats-bookmark-count', async ({
    request,
  }) => {
    const tag = uniqueTag();
    const { conversationId, otherId } = await seedBookmarkedPair(request, token, userId, tag);
    await setRetentionMode(request, token, userId);
    const rename = await requestResult(request, {
      path: '/api/convos/update',
      token,
      method: 'POST',
      data: { arg: { conversationId, title: 'Renamed under ephemeral' } },
    });
    expect(rename.ok, `Expected the rename to succeed: ${rename.text}`).toBe(true);

    const removed = await requestResult(request, {
      path: '/api/convos',
      token,
      method: 'DELETE',
      data: { arg: { conversationId } },
    });
    expect(removed.ok, `Expected the delete to succeed: ${removed.text}`).toBe(true);

    expect(await readConversation(conversationId)).toBeNull();
    expect(
      await bookmarkCount(request, token, tag),
      'deleting the converted chat must not take the count of the chat still bookmarked',
    ).toBe(1);
    expect(await bookmarkedChats(request, token, tag)).toEqual([otherId]);
  });

  test('chats stay permanent under the default retention mode @scenario:chats-stay-permanent-under-the-default-retention-mode', async ({
    page,
    request,
  }) => {
    await startMockChat(page);

    const response = await sendMessageAndWaitForCompletion(page, 'Ordinary saved turn');
    const conversationId = ((await response.json()) as { conversationId?: string }).conversationId;
    expect(conversationId, 'the turn must identify its conversation').toBeTruthy();
    cleanupConversationIds.push(conversationId as string);

    const conversation = await readConversation(conversationId as string);
    expect(conversation?.isTemporary ?? false).toBe(false);
    expect(conversation?.expiredAt ?? null).toBeNull();

    const history = await requestResult(request, { path: '/api/convos?limit=25', token });
    expect(history.text).toContain(conversationId as string);
  });
});
