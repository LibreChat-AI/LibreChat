import { expect } from '@playwright/test';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { Page, Response } from '@playwright/test';

/** Substring of the reply emitted by the mock LLM server. */
export const MOCK_REPLY_TEXT = 'E2E mock reply';

/** Custom endpoints defined in e2e/config/librechat.e2e.yaml. */
export const MOCK_ENDPOINTS = [
  { label: 'Mock Provider A', model: 'mock-model-a' },
  { label: 'Mock Provider B', model: 'mock-model-b' },
] as const;

export type MockEndpoint = { label: string; model: string };

export const NEW_CHAT_PATH = '/c/new';

type RefreshTokenBody = {
  token?: string;
};

type AgentGenerationStart = {
  conversationId?: string;
};

type CompletionOptions = {
  timeout?: number;
};

const DEFAULT_COMPLETION_TIMEOUT = 20_000;

export function isAgentsStream(response: Response) {
  return isAgentGenerationStart(response);
}

export function isAgentGenerationStart(response: Response) {
  const { pathname } = new URL(response.url());
  const isAgentsChat = pathname === '/api/agents/chat' || pathname.startsWith('/api/agents/chat/');
  return (
    response.request().method() === 'POST' &&
    isAgentsChat &&
    !pathname.endsWith('/abort') &&
    response.status() === 200
  );
}

/** The name starts with the current model once there is one. */
export const modelSelectorTrigger = (page: Page) =>
  page.getByRole('button', { name: /(^|, )Select a model$/ }).first();

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a computed color paints nothing. Only a four-part `rgba()` whose last part is zero
 * does: matching a bare trailing `, 0)` also catches opaque black, `rgb(0, 0, 0)`, and every
 * color with no blue in it.
 */
export const isTransparentColor = (color: string) =>
  color === 'transparent' || /^rgba\(.*,\s*0\)$/.test(color);

/** Open the model selector, choose an endpoint, then its model (committed on the model click). */
export async function selectMockEndpoint(page: Page, endpoint: MockEndpoint) {
  const trigger = modelSelectorTrigger(page);
  await trigger.click();
  const option = page.getByRole('treeitem', { name: endpoint.label });
  await expect(option).toBeVisible();
  const expands = (await option.getAttribute('aria-expanded')) != null;
  await option.click();
  if (expands) {
    await page
      .getByRole('option')
      .filter({ has: page.getByText(endpoint.model, { exact: true }) })
      .click();
  }
  await expect(trigger).toContainText(expands ? endpoint.model : endpoint.label);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
}

/**
 * Keeps this page's queued rows in the tab. A durable row keeps its server order and its
 * own sending, so reordering and holding are local-row interactions; an older server's
 * unsupported reply to the enqueue is what keeps a row local.
 */
export async function keepQueueLocal(page: Page) {
  await page.route(/\/api\/agents\/chat\/queued-turns(\/v\d+)?$/, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 404, json: {} })
      : route.fallback(),
  );
}

/** Open the model selector and choose a configured model spec by label. */
export async function selectModelSpec(page: Page, label: string) {
  const trigger = modelSelectorTrigger(page);
  await expect(trigger).toBeVisible();
  if ((await trigger.textContent())?.includes(label)) {
    return;
  }
  await trigger.click();
  await page
    .getByRole('treeitem', { name: new RegExp(`(^|\\s)${escapeRegExp(label)}\\b`) })
    .click();
  await expect(trigger).toContainText(label);
}

/** Toggle a built-in tool row on from the composer palette and wait for its chip. */
async function enableBuiltinTool(page: Page, label: string) {
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const row = page
    .getByRole('dialog', { name: 'Attach and tools' })
    .getByRole('button', { name: label, exact: true });
  await expect(row).toBeVisible();
  await row.click();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(
    page.getByTestId('composer-active-builtin').filter({ hasText: label }),
  ).toBeVisible();
  /* Wait for the palette to finish closing. Reopening it during the leave
     animation resumes the same popover rather than mounting a fresh one, so the
     list keeps the scroll offset this click left it at, and the Attach rows at
     the top sit outside the virtualized window a caller then queries. */
  await expect(page.getByRole('dialog', { name: 'Attach and tools' })).toHaveCount(0);
}

/** Enable the ephemeral Skills capability from the composer palette. */
export async function enableSkills(page: Page) {
  await enableBuiltinTool(page, 'Skills');
}

/** Enable the ephemeral Memory capability from the composer palette. */
export async function enableMemory(page: Page) {
  await enableBuiltinTool(page, 'Memory');
}

/** Enable the ephemeral Code Interpreter (execute_code) capability from the palette. */
export async function enableCodeInterpreter(page: Page) {
  await enableBuiltinTool(page, 'Run code');
}

/** Enable the ephemeral File Search capability from the composer palette. */
export async function enableFileSearch(page: Page) {
  await enableBuiltinTool(page, 'File search');
}

/** The conversation messages container. */
export const messagesView = (page: Page) => page.getByTestId('messages-view');

/** Build the mock-model reply trigger and its expected rendered text for a label. */
export const replyPrompt = (label: string) => `E2E_REPLY:${label}`;
export const replyText = (label: string) => `E2E reply ${label}`;

/** Same, for a reply that streams a reasoning part ahead of its text part. */
export const thinkPrompt = (label: string) => `E2E_THINK_REPLY:${label}`;
export const thinkText = (label: string) => `E2E reasoning ${label}`;

/** The mock reply as rendered in the conversation, scoped to the messages view. */
export function mockReply(page: Page) {
  return messagesView(page).getByText(new RegExp(MOCK_REPLY_TEXT, 'i'));
}

/**
 * Type a message and wait only for generation admission. Use this lower-level
 * helper when a test intentionally observes a live, paused, aborted, or failed run.
 */
export async function sendMessage(page: Page, text: string): Promise<Response> {
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.click();
  await input.fill(text);
  // A restored chat can accept a draft before its workspace and target reads permit sending.
  await expect(page.getByTestId('send-button')).toBeEnabled({ timeout: 30000 });
  const [response] = await Promise.all([
    page.waitForResponse(isAgentsStream, { timeout: 30000 }),
    input.press('Enter'),
  ]);
  return response;
}

function formatPersistedMessages(messages: TMessage[]): string {
  return JSON.stringify(
    messages.map(
      ({ content, error, isCreatedByUser, messageId, parentMessageId, text, unfinished }) => ({
        messageId,
        parentMessageId,
        isCreatedByUser,
        unfinished,
        error,
        text: typeof text === 'string' ? text.slice(0, 200) : text,
        content: content?.map((part) => ({
          type: part?.type,
          ...(part?.type === ContentTypes.ERROR
            ? { error: part[ContentTypes.ERROR], text: part.text }
            : {}),
        })),
      }),
    ),
    null,
    2,
  );
}

function conversationIdFromUrl(url: string): string | undefined {
  const match = new URL(url).pathname.match(/^\/c\/([^/]+)\/?$/);
  const conversationId = match?.[1];
  return conversationId && conversationId !== 'new'
    ? decodeURIComponent(conversationId)
    : undefined;
}

/**
 * Send a message and require the resulting assistant response to be durably finalized.
 * A streamed answer is not success until its persisted message is terminal and error-free.
 */
export async function sendMessageAndWaitForCompletion(
  page: Page,
  text: string,
  options: CompletionOptions = {},
): Promise<Response> {
  const token = await getAccessToken(page);
  const existingConversationId = conversationIdFromUrl(page.url());
  /** The POST messageId is an optimistic UI placeholder; BaseClient persists a
   * server-generated user ID. Snapshot history before admission so the new
   * canonical user→assistant edge can be identified without matching prompt text. */
  const existingMessages = existingConversationId
    ? await fetchJson<TMessage[]>(
        page,
        `/api/messages/${encodeURIComponent(existingConversationId)}`,
        token,
      )
    : [];
  const existingMessageIds = new Set(existingMessages.map((message) => message.messageId));

  const response = await sendMessage(page, text);
  const start = (await response.json()) as AgentGenerationStart;
  const conversationId = start.conversationId;

  if (!conversationId || conversationId === 'new') {
    throw new Error(
      `Generation admission did not identify a persisted turn: ${JSON.stringify({
        conversationId,
      })}`,
    );
  }
  if (existingConversationId && existingConversationId !== conversationId) {
    throw new Error(
      `Generation admission changed conversations unexpectedly: ${JSON.stringify({
        existingConversationId,
        conversationId,
      })}`,
    );
  }

  let assistantMessages: TMessage[] = [];
  let newMessages: TMessage[] = [];
  let latestMessages: TMessage[] = [];
  let latestReadError: string | undefined;

  try {
    await expect
      .poll(
        async () => {
          try {
            latestMessages = await fetchJson<TMessage[]>(
              page,
              `/api/messages/${encodeURIComponent(conversationId)}`,
              token,
            );
            latestReadError = undefined;
          } catch (error) {
            latestReadError = error instanceof Error ? error.message : String(error);
            return false;
          }

          newMessages = latestMessages.filter(
            (message) => !existingMessageIds.has(message.messageId),
          );
          const userMessageIds = new Set(
            newMessages
              .filter((message) => message.isCreatedByUser === true)
              .map((message) => message.messageId),
          );
          assistantMessages = newMessages.filter(
            (message) =>
              message.isCreatedByUser === false &&
              message.parentMessageId != null &&
              userMessageIds.has(message.parentMessageId),
          );
          return (
            userMessageIds.size > 0 &&
            assistantMessages.length > 0 &&
            assistantMessages.every((message) => message.unfinished === false)
          );
        },
        {
          timeout: options.timeout ?? DEFAULT_COMPLETION_TIMEOUT,
          intervals: [250, 500, 1_000],
          message: 'new assistant response should be durably finalized',
        },
      )
      .toBe(true);
  } catch (error) {
    const pollError = error instanceof Error ? error.message : String(error);
    throw new Error(
      [
        'Timed out waiting for the new assistant response to be durably finalized.',
        latestReadError ? `Latest message read failed: ${latestReadError}` : undefined,
        `Pre-existing message IDs: ${JSON.stringify([...existingMessageIds])}`,
        `New persisted messages: ${formatPersistedMessages(newMessages)}`,
        `Persisted messages: ${formatPersistedMessages(latestMessages)}`,
        pollError,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const failedMessage = assistantMessages.find(
    (message) =>
      message.error === true ||
      message.content?.some((part) => part?.type === ContentTypes.ERROR) === true,
  );
  if (failedMessage) {
    throw new Error(
      `Persisted assistant response contains an unexpected error: ${formatPersistedMessages([
        failedMessage,
      ])}`,
    );
  }

  if (!existingConversationId) {
    await expect
      .poll(() => conversationIdFromUrl(page.url()), {
        timeout: 5_000,
        intervals: [100, 250, 500],
        message: 'new conversation route should use the admitted conversation ID',
      })
      .toBe(conversationId);
  }

  return response;
}

/**
 * Cleanup: stops the turn the page still shows as running, and returns whether there was one. The
 * turn can end by itself between the check and the click, which then has no button to find; only
 * that failure is ignored.
 */
export async function stopIfRunning(page: Page): Promise<boolean> {
  const stop = page.getByRole('button', { name: 'Stop generating' });
  if (!(await stop.isVisible().catch(() => false))) return false;
  await stop.click({ timeout: 5_000 }).catch(async (error: Error) => {
    if (await stop.isVisible()) throw error;
  });
  await expect(stop).toBeHidden({ timeout: 10_000 });
  return true;
}

export async function getAccessToken(page: Page): Promise<string> {
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, text, json };
  });

  if (!result.ok) {
    throw new Error(
      `Expected /api/auth/refresh to return 2xx, got ${result.status}: ${result.text}`,
    );
  }

  const body = result.json as RefreshTokenBody | null;
  if (!body?.token) {
    throw new Error(`Expected /api/auth/refresh to return a token, got: ${result.text}`);
  }

  return body.token;
}

type JsonRequest = {
  path: string;
  token: string;
  method?: string;
  body?: unknown;
};

async function sendJson(page: Page, params: JsonRequest) {
  return page.evaluate(
    async ({ accessToken, body, method, urlPath }) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
      };
      const init: RequestInit = {
        method,
        credentials: 'include',
        headers,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetch(urlPath, init);
      const text = await response.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { ok: response.ok, status: response.status, text, json };
    },
    {
      accessToken: params.token,
      body: params.body,
      method: params.method ?? 'GET',
      urlPath: params.path,
    },
  );
}

function jsonBody<T>(params: JsonRequest, result: Awaited<ReturnType<typeof sendJson>>): T {
  if (!result.ok) {
    throw new Error(
      `Expected ${params.method ?? 'GET'} ${params.path} to return 2xx, got ${result.status}: ${result.text}`,
    );
  }
  return result.json as T;
}

export async function requestJson<T>(page: Page, params: JsonRequest): Promise<T> {
  return jsonBody<T>(params, await sendJson(page, params));
}

export async function fetchJson<T>(page: Page, path: string, token: string): Promise<T> {
  return requestJson<T>(page, { path, token });
}

/**
 * A run's status, or `undefined` while the route answers 503 `SERVER_NOT_READY`: it does so, with
 * `Retry-After`, while the state of an ended or paused run is being saved, and the app asks again.
 * Any other failure throws. Poll this wherever the run being read may be ending.
 */
export async function readRunStatus<T = { active: boolean }>(
  page: Page,
  conversationId: string,
  token: string,
): Promise<T | undefined> {
  const params = { path: `/api/agents/chat/status/${encodeURIComponent(conversationId)}`, token };
  const result = await sendJson(page, params);
  const code = (result.json as { code?: unknown } | null)?.code;
  if (result.status === 503 && code === 'SERVER_NOT_READY') {
    return undefined;
  }
  return jsonBody<T>(params, result);
}

/** Base URLs of the fake code-exec + RAG servers started by playwright.config.mock.ts. */
/** Defaults must match `playwright.config.mock.ts`, which keeps these clear of
 *  the MCP (8765/8766) and label (8889) fixtures. */
export const CODE_API_BASE = `http://127.0.0.1:${process.env.E2E_CODE_API_PORT || '8790'}`;
export const RAG_API_BASE = `http://127.0.0.1:${process.env.E2E_RAG_API_PORT || '8791'}`;

export type CodeProvisionRecord = {
  filename: string;
  kind: string;
  id: string;
  storage_session_id: string;
  fileId: string;
};

export type CodeExecRecord = { lang: string; code: string; fileNames: string[] };

/** Every `/v1/exec` the fake code server received, with the file names mounted on each. */
export async function getCodeExecs(page: Page): Promise<CodeExecRecord[]> {
  const response = await page.request.get(`${CODE_API_BASE}/__debug/uploads`);
  expect(response.ok(), 'fake code server /__debug/uploads should respond').toBeTruthy();
  const body = (await response.json()) as { execs: CodeExecRecord[] };
  return body.execs;
}

export type RagEmbedRecord = {
  file_id: string;
  filename: string;
  mimeType?: string;
  entity_id: string;
};
export type RagQueryRecord = { file_id: string; query: string };
/** The owners of the stored copies of the file one file_search query read. */
export type RagAnswerRecord = { file_id: string; owners: string[] };

/** Every `/query` the fake RAG service received from file_search. */
export async function getRagQueries(page: Page): Promise<RagQueryRecord[]> {
  const response = await page.request.get(`${RAG_API_BASE}/__debug/embedded`);
  expect(response.ok(), 'fake RAG server /__debug/embedded should respond').toBeTruthy();
  const body = (await response.json()) as { queries: RagQueryRecord[] };
  return body.queries;
}

/** Which stored copies the fake RAG service answered each file_search query from. */
export async function getRagAnswers(page: Page): Promise<RagAnswerRecord[]> {
  const response = await page.request.get(`${RAG_API_BASE}/__debug/embedded`);
  expect(response.ok(), 'fake RAG server /__debug/embedded should respond').toBeTruthy();
  const body = (await response.json()) as { answers: RagAnswerRecord[] };
  return body.answers;
}

/** Files the fake code server received via /upload (proof they reached the code env). */
export async function getCodeProvisionedUploads(page: Page): Promise<CodeProvisionRecord[]> {
  const response = await page.request.get(`${CODE_API_BASE}/__debug/uploads`);
  expect(response.ok(), 'fake code server /__debug/uploads should respond').toBeTruthy();
  const body = (await response.json()) as { uploads: CodeProvisionRecord[] };
  return body.uploads;
}

/** Files the fake RAG server embedded via /embed (proof they reached the vector DB). */
export async function getRagEmbedded(page: Page): Promise<RagEmbedRecord[]> {
  const response = await page.request.get(`${RAG_API_BASE}/__debug/embedded`);
  expect(response.ok(), 'fake RAG server /__debug/embedded should respond').toBeTruthy();
  const body = (await response.json()) as { embedded: RagEmbedRecord[] };
  return body.embedded;
}

/** Store a copy of a file's vectors in the fake RAG server under an entity or a user, as a
 *  deployment already holding them would; nothing is recorded as embedded. */
export async function seedRagCopy(
  page: Page,
  copy: { file_id: string; filename: string; entity_id?: string; user_id?: string },
): Promise<void> {
  const response = await page.request.post(`${RAG_API_BASE}/__debug/store`, { data: copy });
  expect(response.ok(), 'fake RAG server /__debug/store should respond').toBeTruthy();
}

/** Clear both fake servers' recorded provisioning (call at test start for isolation). */
export async function resetProvisioning(page: Page): Promise<void> {
  await Promise.all([
    page.request.post(`${CODE_API_BASE}/__debug/reset`),
    page.request.post(`${RAG_API_BASE}/__debug/reset`),
  ]);
}

/** Shape of a file record as returned by POST /api/files and GET /api/files. */
export type UploadedFile = {
  file_id?: string;
  filename?: string;
  type?: string;
  llmDeliveryPath?: string;
  embedded?: boolean;
  metadata?: { codeEnvRef?: { storage_session_id?: string; file_id?: string } };
};

export type AttachFile = { name: string; mimeType: string; content: string };

/** Unique, filesystem-safe name so tests never collide on accumulated fake-server state. */
export const uniqueName = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

const isFilesUpload = (url: string, method: string) =>
  method === 'POST' && /\/api\/files(?:\?|$)/.test(new URL(url).pathname);

/** Wait for the next POST /api/files upload response. */
export function waitForUpload(page: Page) {
  return page.waitForResponse((r) => isFilesUpload(r.url(), r.request().method()), {
    timeout: 30000,
  });
}

/** Attach a file through the palette's implicit local/provider source row. */
export async function uploadViaUnifiedButton(page: Page, file: AttachFile) {
  const uploadResponse = waitForUpload(page);
  await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools', exact: true });
  const sourceRow = palette.getByRole('button', {
    name: /^(From local computer|Upload to provider)$/,
  });
  await expect(sourceRow).toBeVisible();
  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), sourceRow.click()]);
  await fileChooser.setFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.content, 'utf8'),
  });
  return uploadResponse;
}

const legacyDestinationRows: Record<string, { key: string; label: string }> = {
  'Upload to code environment': {
    key: 'local:execute_code',
    label: 'Upload to code environment',
  },
  'Upload for file search': {
    key: 'local:file_search',
    label: 'Upload for file search',
  },
};

/** Attach through a named legacy destination row in the composer palette. */
export async function uploadViaLegacyOption(page: Page, optionName: string, file: AttachFile) {
  const destination = legacyDestinationRows[optionName];
  if (destination == null) {
    throw new Error(`Unsupported legacy upload destination: ${optionName}`);
  }

  const uploadResponse = waitForUpload(page);
  await page.getByRole('button', { name: 'Attach and tools', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools', exact: true });
  const moreOptions = palette.getByRole('button', { name: 'More upload options', exact: true });
  await expect(moreOptions).toBeVisible();
  await moreOptions.click();
  const destinationRow = palette
    .locator(`[data-row-key="${destination.key}"]`)
    .getByRole('button', {
      name: destination.label,
      exact: true,
    });
  await expect(destinationRow).toBeVisible();
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    destinationRow.click(),
  ]);
  await fileChooser.setFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.content, 'utf8'),
  });
  return uploadResponse;
}

/** Identity stays stable when Running and Finished reorder the sidebar. */
export const conversationRow = (page: Page, conversationUrl: string = page.url()) => {
  const id = new URL(conversationUrl).pathname.split('/c/')[1];
  expect(id).toMatch(/^[0-9a-f-]{36}$/i);
  return page
    .getByTestId('convo-item')
    .and(page.locator(`[data-conversation-id="${id}"]`))
    .first();
};
