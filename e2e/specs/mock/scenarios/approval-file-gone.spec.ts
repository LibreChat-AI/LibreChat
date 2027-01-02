import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  APPROVAL_PROMPT_MARKER,
  uniqueLabel,
  approvalCards,
  isResumeRequest,
  createApprovalAgent,
  composerApprovalPanel,
  clearApprovalInvocations,
  expectApprovalInvocationCount,
} from '../approvals.helpers';
import {
  uniqueName,
  replyText,
  replyPrompt,
  sendMessage,
  messagesView,
  uploadViaUnifiedButton,
} from '../helpers';
import { cleanupAgent, waitForConversationId } from '../agents.helpers';
import { selectAgent } from '../subagents.helpers';

const ENDED =
  'A file this answer needs is no longer available. Send your message again to go on without it.';

/** The account menu sits behind the mobile drawer on a phone-width viewport. */
test.use({ viewport: { width: 1280, height: 800 } });

/** Attaches a text file to the message that is written next. */
async function attach(page: Page): Promise<string> {
  const name = `${uniqueName('gone')}.txt`;
  const response = await uploadViaUnifiedButton(page, {
    name,
    mimeType: 'text/plain',
    content: 'Numbers that the answer needs.\n',
  });
  expect(response.ok()).toBeTruthy();
  await expect(
    page.getByTestId('composer-tray').getByRole('button', { name, exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  return name;
}

async function deleteInLibrary(page: Page, name: string) {
  await page.getByTestId('nav-user').click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const library = page.getByRole('dialog', { name: 'File library', exact: true });
  /* The library searches a moment after the typing, and drops the selection when it does. */
  await Promise.all([
    page.waitForResponse(
      (candidate) => {
        const url = new URL(candidate.url());
        return (
          url.pathname === '/api/files' && url.searchParams.get('search') === name && candidate.ok()
        );
      },
      { timeout: 15_000 },
    ),
    library.locator('#files-filter').fill(name),
  ]);
  const row = library.getByRole('table').getByRole('row').filter({ hasText: name });
  const checkbox = row.getByRole('checkbox');
  await checkbox.click({ timeout: 15_000 });
  await expect(checkbox).toBeChecked();
  await library.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 15_000 });
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === '/api/files/trash',
    ),
    page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click(),
  ]);
  expect(response.ok()).toBeTruthy();
  await expect(row).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(library).toBeHidden();
}

async function approve(page: Page) {
  const panel = composerApprovalPanel(page);
  await panel.getByRole('button', { name: 'Approve' }).click();
  await Promise.all([
    page.waitForResponse(
      (candidate) => isResumeRequest(candidate.request()) && candidate.status() === 200,
    ),
    panel.getByRole('button', { name: 'Continue', exact: true }).click(),
  ]);
}

/** The turn is over: it says why, its call reads as not run, and the next message can be written. */
async function expectEnded(page: Page, label: string) {
  const view = messagesView(page);
  await expect(view.getByText(ENDED, { exact: true })).toBeVisible({ timeout: 30_000 });
  const call = view.locator(
    `[data-testid="tool-call"][data-tool-call-id="call_e2e_approval_${label}"]`,
  );
  await expect(call.getByRole('button', { name: /^Not run: approval_probe/ })).toBeVisible();
  await expect(call.getByRole('button', { name: /^Ran / })).toHaveCount(0);

  await expect(view.getByText(/^Generating/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
  await expect(approvalCards(page)).toHaveCount(0);
  await expect(composerApprovalPanel(page)).toHaveCount(0);
  await expect(page.getByTestId('pending-tool-approval-button')).toHaveCount(0);

  const input = page.getByRole('textbox', { name: 'Message input' });
  await expect(input).toBeEditable();
  await expect(input).toHaveValue('');
}

test('a turn that waited says that its file is gone, and the chat goes on @scenario:approval-after-file-deleted-says-so', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const label = uniqueLabel();
  const value = `original-${label}`;
  clearApprovalInvocations(value);
  const agent = await createApprovalAgent(page);
  try {
    await selectAgent(page, agent.name ?? '');
    const name = await attach(page);
    await sendMessage(page, `${APPROVAL_PROMPT_MARKER}${label}`);
    await waitForConversationId(page);
    await expect(composerApprovalPanel(page)).toBeVisible({ timeout: 30_000 });

    await deleteInLibrary(page, name);
    await approve(page);
    await expectEnded(page, label);
    await expectApprovalInvocationCount(value, 0);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectEnded(page, label);

    await sendMessage(page, replyPrompt(label));
    await expect(messagesView(page).getByText(replyText(label), { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    clearApprovalInvocations(value);
    await cleanupAgent(page, agent.id);
  }
});
