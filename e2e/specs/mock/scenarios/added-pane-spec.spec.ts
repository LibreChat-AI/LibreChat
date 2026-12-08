import { expect, test } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';

/**
 * A second conversation pane on a model spec runs with that spec's preset, as the main pane does:
 * the spec's private prompt reaches the pane's own model, and the main pane does not receive it.
 *
 * Clients receive specs without their private fields, so a pane on a spec sends only the spec's
 * name. The model selector lists no spec with a private prompt in this harness, so the added pane
 * is moved onto the hidden `e2e-handoff-specialist` spec in flight, in exactly that shape.
 */
const SPEC = 'e2e-handoff-specialist';
const PROBE = 'E2E_ASSERT_PROJECT_CONTEXT: specialist';
const PASSED = 'E2E project context assertion passed: specialist';
const FAILED = 'E2E project context assertion failed: expected specialist';

test.describe('added pane model spec', () => {
  test("a second pane on a model spec answers with that spec's prompt @scenario:added-pane-answers-with-its-own-spec-prompt", async ({
    page,
  }) => {
    const width = page.viewportSize()?.width ?? 0;
    test.skip(width < 768, 'the multi-conversation control is hidden below md');
    test.setTimeout(90_000);

    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await page.getByTestId('add-multi-convo-button').click();
    await page.route(
      (url) => url.pathname.startsWith('/api/agents/chat/'),
      async (route) => {
        const request = route.request();
        const body = request.method() === 'POST' ? request.postDataJSON() : null;
        if (body?.addedConvo == null) {
          return route.continue();
        }
        return route.continue({
          postData: JSON.stringify({ ...body, addedConvo: { ...body.addedConvo, spec: SPEC } }),
        });
      },
    );

    const run = await sendMessage(page, PROBE);
    expect(run.ok()).toBeTruthy();

    await expect(messagesView(page).getByText(PASSED, { exact: true })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(messagesView(page).getByText(FAILED)).toHaveCount(1);
  });
});
