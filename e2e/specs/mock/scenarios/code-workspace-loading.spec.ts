import type { Page, Request } from '@playwright/test';
import { LIA_ID, installCodeMocks, openCodeChat, singleMachine } from './codeWorkspaceMocks';
import { expect, test } from '../fixtures';

const ENVIRONMENT = singleMachine();
const STATUS_ROUTE = `**/api/code-environments/${ENVIRONMENT.id}/status`;
const STARTER = 'List the files in this project';

const workspaceChip = (page: Page) => page.getByTestId('code-workspace');
const messageInput = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const sendButton = (page: Page) => page.getByTestId('send-button');

const isTurn = (request: Request) =>
  request.method() === 'POST' &&
  /^\/api\/agents\/chat(\/agents)?$/.test(new URL(request.url()).pathname);

type Turn = {
  text?: string;
  codeEnvironmentMode?: string;
  codeWorkspaces?: Array<{ environmentId: string; workspaceId: string }>;
};

/** The turns the page starts. They are held, since the mocked agent has no run behind it. */
async function recordTurns(page: Page): Promise<Turn[]> {
  const turns: Turn[] = [];
  await page.route('**/api/agents/chat**', async (route) => {
    if (!isTurn(route.request())) {
      await route.fallback();
      return;
    }
    turns.push(route.request().postDataJSON() as Turn);
  });
  return turns;
}

/** Keeps the machine's status loading until the returned function lets it through. */
async function holdStatus(page: Page): Promise<() => void> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(STATUS_ROUTE, async (route) => {
    await held;
    await route.fallback();
  });
  return release;
}

async function openHeld(page: Page) {
  await installCodeMocks(page, { environments: [ENVIRONMENT], starters: [STARTER] });
  const release = await holdStatus(page);
  const turns = await recordTurns(page);
  await openCodeChat(page);
  await expect(workspaceChip(page)).toContainText('Loading workspace…');
  return { release, turns };
}

const attached = {
  codeEnvironmentMode: 'attached',
  codeWorkspaces: [expect.objectContaining({ workspaceId: 'librechat' })],
};

test.describe('a new chat whose code workspace is still loading', () => {
  test('Enter and the send button wait for the workspace @scenario:first-send-waits-for-code-workspace', async ({
    page,
  }) => {
    const { release, turns } = await openHeld(page);
    await messageInput(page).fill('Which files are here?');
    await expect(sendButton(page)).toBeDisabled();
    await messageInput(page).press('Enter');
    await expect(messageInput(page)).toHaveValue('Which files are here?');
    await expect(messageInput(page)).toHaveAccessibleDescription(/Loading workspace/);
    expect(turns).toEqual([]);

    release();
    await expect(workspaceChip(page)).toContainText('librechat');
    await expect(sendButton(page)).toBeEnabled();
    await messageInput(page).press('Enter');
    await expect.poll(() => turns).toEqual([expect.objectContaining(attached)]);
  });

  test('a conversation starter waits in the composer @scenario:starter-waits-for-code-workspace', async ({
    page,
  }) => {
    const { release, turns } = await openHeld(page);
    await page.getByRole('button', { name: STARTER }).click();
    await expect(messageInput(page)).toHaveValue(STARTER);
    expect(turns).toEqual([]);

    release();
    await expect(sendButton(page)).toBeEnabled();
    await sendButton(page).click();
    await expect
      .poll(() => turns)
      .toEqual([expect.objectContaining({ text: STARTER, ...attached })]);
  });

  test('a prompt sent from the address waits and then goes out @scenario:url-send-waits-for-code-workspace', async ({
    page,
  }) => {
    await installCodeMocks(page, { environments: [ENVIRONMENT] });
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...((await response.json()) as Record<string, unknown>),
          autoSubmitFromUrlOptIn: true,
          codeEnvironmentDecisionVersion: 1,
        },
      });
    });
    const release = await holdStatus(page);
    const turns = await recordTurns(page);
    const query = new URLSearchParams({
      endpoint: 'agents',
      agent_id: LIA_ID,
      prompt: 'Summarize the readme',
      submit: 'true',
    });
    await page.goto(`/c/new?${query}`);
    await expect(workspaceChip(page)).toContainText('Loading workspace…', { timeout: 30000 });
    await expect(messageInput(page)).toHaveValue('Summarize the readme');
    expect(turns).toEqual([]);

    release();
    await expect
      .poll(() => turns)
      .toEqual([expect.objectContaining({ text: 'Summarize the readme', ...attached })]);
  });

  test('choosing no workspace sends at once @scenario:no-workspace-sends-while-loading', async ({
    page,
  }) => {
    const { turns } = await openHeld(page);
    await messageInput(page).fill('Just a question');
    await workspaceChip(page).click();
    await page.getByRole('menuitemradio', { name: /^No workspace/ }).click();
    await expect(sendButton(page)).toBeEnabled();
    await sendButton(page).click();
    await expect
      .poll(() => turns)
      .toEqual([expect.objectContaining({ codeEnvironmentMode: 'without_attached' })]);
  });

  test('a status that never comes is given up and stops holding the send @scenario:unanswered-workspace-status-releases-send', async ({
    page,
  }) => {
    await installCodeMocks(page, { environments: [ENVIRONMENT] });
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...((await response.json()) as Record<string, unknown>),
          codeEnvironmentDecisionVersion: 1,
          clientLimits: { codeStatusMs: 1500 },
        },
      });
    });
    await holdStatus(page);
    const turns = await recordTurns(page);
    await openCodeChat(page);
    await expect(workspaceChip(page)).toContainText('Loading workspace…');
    await messageInput(page).fill('Are you there?');
    await messageInput(page).press('Enter');
    await expect(messageInput(page)).toHaveValue('Are you there?');
    expect(turns).toEqual([]);

    await expect(workspaceChip(page)).toContainText('Workspace unavailable', { timeout: 20000 });
    await expect(messageInput(page)).toHaveValue('Are you there?');
    await expect(sendButton(page)).toBeEnabled();
    await sendButton(page).click();
    await expect
      .poll(() => turns)
      .toEqual([
        expect.objectContaining({
          text: 'Are you there?',
          codeEnvironmentMode: 'without_attached',
        }),
      ]);
  });

  test('a status that fails is named and stops holding the send @scenario:failed-workspace-status-releases-send', async ({
    page,
  }) => {
    await installCodeMocks(page, { environments: [ENVIRONMENT] });
    let asked = 0;
    await page.route(STATUS_ROUTE, async (route) => {
      asked += 1;
      if (asked > 1) {
        /** The refresh ten seconds later stays on its way: a new try must not hold the send again. */
        return;
      }
      await route.fulfill({ status: 404, json: { error: 'Code environment was not found' } });
    });
    const turns = await recordTurns(page);
    await openCodeChat(page);
    await expect(workspaceChip(page)).toContainText('Workspace unavailable');
    await messageInput(page).fill('Are you there?');
    await expect.poll(() => asked, { timeout: 20000 }).toBeGreaterThan(1);
    await expect(workspaceChip(page)).toContainText('Workspace unavailable');
    await expect(sendButton(page)).toBeEnabled();
    await sendButton(page).click();
    await expect
      .poll(() => turns)
      .toEqual([expect.objectContaining({ codeEnvironmentMode: 'without_attached' })]);
  });
});
