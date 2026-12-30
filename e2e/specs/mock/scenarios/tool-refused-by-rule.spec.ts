import type { Locator } from '@playwright/test';
import { APPROVAL_TOOL_ID, createApprovalAgent, uniqueLabel } from '../approvals.helpers';
import { createAgent, childActivityPanel, selectAgent } from '../subagents.helpers';
import { cleanupAgent, uniqueAgentName, waitForConversationId } from '../agents.helpers';
import { getAccessToken, messagesView, sendMessage } from '../helpers';
import { expect, test } from '../fixtures';

const REFUSAL = 'Blocked: E2E rule refuses this call.';

/** The card of a call that a rule refused unasked: it says so, and shows the rule's words. */
async function expectNotRun(view: Locator, label: string) {
  const card = view.locator(
    `[data-testid="tool-call"][data-tool-call-id="call_e2e_approval_${label}"]`,
  );
  const toggle = card.getByRole('button', { name: /^Not run: approval_probe/ });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  await expect(card.getByRole('button', { name: /^Ran / })).toHaveCount(0);
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(view.getByText(REFUSAL, { exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

test('a call that a rule refuses does not read as one that ran @scenario:tool-refused-by-rule-reads-not-run', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel();
  const agent = await createApprovalAgent(page);
  try {
    await selectAgent(page, agent.name ?? '');
    await sendMessage(page, `E2E_TOOL_REFUSED:${label}`);
    await expect(messagesView(page).getByText(/^E2E approval outcomes:/)).toBeVisible({
      timeout: 30_000,
    });
    await expectNotRun(messagesView(page), label);
    await page.reload();
    await expectNotRun(messagesView(page), label);
  } finally {
    await cleanupAgent(page, agent.id);
  }
});

test('nor does one in the thread of a background subagent @scenario:background-subagent-refused-call-reads-not-run', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const label = uniqueLabel();
  const child = await createApprovalAgent(page);
  const token = await getAccessToken(page);
  const parent = await createAgent(page, token, uniqueAgentName('E2E Refusal Parent'), {
    enabled: true,
    allowSelf: false,
    agent_ids: [child.id],
  });
  try {
    expect(child.tools).toContain(APPROVAL_TOOL_ID);
    await selectAgent(page, parent.name ?? '');
    await sendMessage(page, `E2E_SUBAGENT_REFUSED:${child.id}:${label}`);
    await waitForConversationId(page);
    const card = messagesView(page).locator(
      '[data-subagent-tool-call^="call_e2e_subagent_refused_"][data-subagent-thread]',
    );
    await card.click({ timeout: 30_000 });
    const panel = childActivityPanel(page);
    await expect(panel.getByText(/^E2E approval outcomes:/)).toBeVisible({ timeout: 30_000 });
    await expectNotRun(panel, label);
    await page.reload();
    await card.click({ timeout: 30_000 });
    await expectNotRun(panel, label);
  } finally {
    await cleanupAgent(page, parent.id);
    await cleanupAgent(page, child.id);
  }
});
