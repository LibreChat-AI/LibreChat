import { expect } from '@playwright/test';
import type { AgentSubagentsConfig, GraphEdge } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, fetchJson, getAccessToken, requestJson } from './helpers';
import { readDetachedSubagentSettlement } from './db';

export const AGENT_EDIT_PERMISSION = 2;

/** The app switches layouts on `(max-width: 768px)` — inclusive, so 768 itself
 *  is the sidebar-switcher layout, not the rail. */
const NARROW_MAX_WIDTH = 768;
/** Playwright reports no viewport only for a full-page context, which the mock
 *  projects never use; treat that as the desktop layout. */
const DESKTOP_WIDTH = 1280;
/** `MOBILE_DRAWER_ID` in `client/src/components/UnifiedSidebar/constants.ts`. */
const MOBILE_DRAWER_ID = 'mobile-drawer';

export type AgentSummary = {
  _id: string;
  id: string;
  name?: string;
  description?: string;
  provider: string;
  model: string;
  category?: string;
};

export type ModelParameters = {
  maxContextTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  thinkingBudget?: number;
  fileTokenLimit?: number;
  resendFiles?: boolean;
  promptCache?: boolean;
  thinking?: boolean;
  web_search?: boolean;
};

export type AgentDetail = AgentSummary & {
  instructions?: string;
  model_parameters?: ModelParameters;
  tools?: string[];
  mcpServerNames?: string[];
  edges?: GraphEdge[];
  subagents?: AgentSubagentsConfig;
};

export const uniqueAgentName = (prefix: string) =>
  `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

export async function findAgent(
  page: Page,
  agentName: string,
  token: string,
): Promise<AgentSummary | null> {
  const body = await fetchJson<{ data?: AgentSummary[] }>(
    page,
    `/api/agents?search=${encodeURIComponent(agentName)}&limit=10&requiredPermission=${AGENT_EDIT_PERMISSION}`,
    token,
  );
  return body.data?.find((agent) => agent.name === agentName) ?? null;
}

export async function waitForPersistedAgent(
  page: Page,
  agentName: string,
  description: string,
): Promise<AgentDetail> {
  const token = await getAccessToken(page);
  let latestAgent: AgentDetail | null = null;

  for (let attempt = 0; attempt < 20; attempt++) {
    const agent = await findAgent(page, agentName, token);
    if (agent) {
      latestAgent = await fetchJson<AgentDetail>(
        page,
        `/api/agents/${encodeURIComponent(agent.id)}/expanded`,
        token,
      );
      if (latestAgent.description === description) {
        return latestAgent;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  expect(latestAgent, `Expected agent "${agentName}" to be persisted`).not.toBeNull();
  expect(latestAgent?.description).toBe(description);
  return latestAgent!;
}

export async function openAgentBuilder(
  page: Page,
  { navigate = true }: { navigate?: boolean } = {},
) {
  if (navigate) {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  }

  const form = page.getByRole('form', { name: 'Agent configuration form' });
  /** Which control exists is a layout decision, not a timing one: the rail is
   *  desktop-only, and at or below the app's own `(max-width: 768px)` the same
   *  panels live in the sidebar's switcher menu. Probing the page for one would
   *  turn a slow first paint into the wrong branch. */
  const narrow = (page.viewportSize()?.width ?? DESKTOP_WIDTH) <= NARROW_MAX_WIDTH;

  if (narrow) {
    /** The drawer stays mounted while closed — translated off-canvas and marked
     *  `inert` — and Playwright calls a translated element visible, so both the
     *  switcher and a restored builder form pass a visibility check while they
     *  sit behind an inert drawer. `inert` is the state, and the drawer element
     *  is where the app writes it (`UnifiedSidebar.tsx`), so the drawer is
     *  opened before anything inside it is read or handed back. */
    const drawer = page.locator(`#${MOBILE_DRAWER_ID}`);
    await expect(drawer).toBeAttached();
    if (await drawer.evaluate((element) => element.hasAttribute('inert'))) {
      await page.getByRole('button', { name: 'Open sidebar' }).click();
      await expect(drawer).not.toHaveAttribute('inert', /.*/);
    }
  }

  const builderVisible = await form
    .waitFor({ state: 'visible', timeout: 1000 })
    .then(() => true)
    .catch(() => false);
  if (!builderVisible) {
    if (narrow) {
      await page.getByTestId('panel-switcher-button').click();
      await page.getByRole('menuitemcheckbox', { name: 'Agent Builder' }).click();
    } else {
      const agentBuilderButton = page.getByRole('button', { name: 'Agent Builder' });
      await expect(agentBuilderButton).toBeVisible();
      if ((await agentBuilderButton.getAttribute('aria-pressed')) !== 'true') {
        await agentBuilderButton.click();
      }
    }
  }
  await expect(form).toBeVisible();
  return form;
}

/** Closes the narrow-layout drawer `openAgentBuilder` opened, so it cannot
 *  cover the composer. A no-op on the desktop layout, where the builder is a rail.
 *  Some actions (Select Agent) close the drawer themselves, and the drawer turns
 *  `inert` a frame after its close button leaves; reading the attribute once can
 *  land in between, so this retries until the drawer is closed either way. */
export async function closeMobileDrawer(page: Page) {
  if ((page.viewportSize()?.width ?? DESKTOP_WIDTH) > NARROW_MAX_WIDTH) {
    return;
  }
  const drawer = page.locator(`#${MOBILE_DRAWER_ID}`);
  const closeButton = page.getByRole('button', { name: 'Close sidebar', exact: true });
  await expect(async () => {
    if (await drawer.evaluate((element) => element.hasAttribute('inert'))) {
      return;
    }
    if (await closeButton.isVisible()) {
      await closeButton.click({ timeout: 2_000 });
    }
    await expect(drawer).toHaveAttribute('inert', /.*/, { timeout: 2_000 });
  }).toPass();
}

export async function selectMockModel(page: Page, clickBackToBuilder = false) {
  const form = page.getByRole('form', { name: 'Agent configuration form' });

  await form.locator('label[for="provider"] + button').click();
  await expect(form.getByText('Model parameters', { exact: true })).toBeVisible();

  /** One selector lists each provider with its models, the one the chat header uses. */
  await form.locator('#provider').click();
  await page.getByRole('treeitem', { name: MOCK_ENDPOINTS[0].label }).click();
  /** A model kept from an earlier pick is announced as selected, so its name carries that. */
  await page
    .getByRole('option', { name: new RegExp(`^${MOCK_ENDPOINTS[0].model}(?: selected)?$`) })
    .click();
  await expect(form.locator('#provider')).toContainText(MOCK_ENDPOINTS[0].model);

  if (clickBackToBuilder) {
    await form.getByRole('button', { name: 'Back to builder' }).click();
    await expect(page.getByRole('form', { name: 'Agent configuration form' })).toBeVisible();
  }
}

export async function cleanupAgent(page: Page, agentId?: string) {
  if (!agentId) {
    return;
  }

  const token = await getAccessToken(page);
  await requestJson<{ message?: string }>(page, {
    path: `/api/agents/${encodeURIComponent(agentId)}`,
    token,
    method: 'DELETE',
  });
}

export async function createAgent(page: Page, token: string, name: string): Promise<AgentDetail> {
  return requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Agent for queued follow-up tests.',
      instructions: 'Follow the deterministic end-to-end request exactly.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
}

export async function selectAgent(page: Page, name: string): Promise<void> {
  const form = await openAgentBuilder(page);
  await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name }).click();
  await expect(form.getByLabel('Agent name')).toHaveValue(name);
  await form.getByRole('button', { name: 'Select agent' }).click();
}

/** Extracts the active conversation id from a `/c/<id>` page URL, or `null` on `/c/new`. */
export function conversationIdFromUrl(page: Page): string | null {
  const match = /^\/c\/([^/?#]+)$/.exec(new URL(page.url()).pathname);
  if (!match || match[1] === 'new') {
    return null;
  }
  return decodeURIComponent(match[1]);
}

/**
 * Stops the open chat's run if it still waits on a question or a tool approval. A waiting run stays
 * in `/api/agents/chat/active` after its agent is deleted, so later specs sharing the user see a run
 * going on, and their open chats keep polling for it.
 */
export async function abortPausedRun(page: Page) {
  if (page.isClosed()) {
    return;
  }
  const conversationId = conversationIdFromUrl(page);
  if (!conversationId) {
    return;
  }
  try {
    const token = await getAccessToken(page);
    await page.request.post('/api/agents/chat/abort', {
      headers: { Authorization: `Bearer ${token}` },
      data: { streamId: conversationId, conversationId },
      failOnStatusCode: false,
    });
  } catch {
    // Best-effort cleanup so a teardown error never masks the test failure.
  }
}

/** Waits for the browser URL to settle on `/c/<id>` and returns the decoded conversation id. */
export async function waitForConversationId(page: Page, timeout = 15_000): Promise<string> {
  await expect(page).toHaveURL(/\/c\/(?!new(?:[/?#]|$))[^/?#]+/, { timeout });
  const conversationId = conversationIdFromUrl(page);
  expect(conversationId).not.toBeNull();
  return conversationId!;
}

/**
 * Waits until detached subagent child threads for `parentConversationId`, their
 * completion wake-up trigger deliveries, and any resulting active generations
 * have all settled so background MongoDB writes cannot race with subsequent
 * assertions or later specs sharing the database.
 */
export async function waitForDetachedSubagentsToSettle(
  page: Page,
  parentConversationId: string | null | undefined,
  options: { expectedChildren?: number; token?: string; timeout?: number } = {},
): Promise<void> {
  if (!parentConversationId) {
    return;
  }

  const { expectedChildren = 0, timeout = 60_000 } = options;
  const token = options.token ?? (await getAccessToken(page));

  await expect
    .poll(
      async () => {
        const settlement = await readDetachedSubagentSettlement(parentConversationId);
        const childrenReady = settlement.childConversationIds.length >= expectedChildren;
        if (
          !childrenReady ||
          settlement.activeLeaseCount > 0 ||
          settlement.pendingDeliveryCount > 0
        ) {
          return {
            childrenReady,
            activeLeaseCount: settlement.activeLeaseCount,
            pendingDeliveryCount: settlement.pendingDeliveryCount,
            activeTrackedCount: -1,
          };
        }

        // Check active generations after terminal trigger delivery state so a wake-up
        // run started right before `succeeded` cannot slip past an earlier active check.
        const active = await fetchJson<{ activeJobIds?: string[] }>(
          page,
          '/api/agents/chat/active',
          token,
        );
        const trackedIds = new Set([parentConversationId, ...settlement.childConversationIds]);
        const activeTrackedCount = (active.activeJobIds ?? []).filter((id) =>
          trackedIds.has(id),
        ).length;

        return {
          childrenReady,
          activeLeaseCount: settlement.activeLeaseCount,
          pendingDeliveryCount: settlement.pendingDeliveryCount,
          activeTrackedCount,
        };
      },
      {
        message: `Expected detached subagents and wake-up turns for ${parentConversationId} to settle`,
        timeout,
        intervals: [250, 500, 1000],
      },
    )
    .toEqual({
      childrenReady: true,
      activeLeaseCount: 0,
      pendingDeliveryCount: 0,
      activeTrackedCount: 0,
    });
}
