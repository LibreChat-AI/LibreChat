import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import type { SeedMessage } from '../db';
import { skipUpstream, watchUpstream } from '../upstream';
import { messagesView } from '../helpers';

/**
 * A model may write the short `type="react"` instead of `application/vnd.react`. The type is
 * normalized once, so the row, the Sandpack template, the dependency set and the panel file all
 * take the React path. The component computes its text, so a static template, which would show
 * the source instead of running it, cannot produce the asserted string.
 *
 * Running the component takes Sandpack's hosted runtime: its bundler, the npm version lookup and
 * the package CDN, none of which the run owns. The row, the template and the panel file are
 * asserted without it. The computed text is asserted whenever those hosts answer; when one of
 * them does not, the test ends as skipped and names the request, since no change under test can
 * make an outside host answer.
 */
test.describe.configure({ timeout: 180_000 });

/**
 * The hosts a runtime boot waits on: the bundler and the package CDN (`codesandbox.io`), the
 * npm version lookup, and the packager the CDN falls back to for a version it has not built.
 * Sandpack's telemetry collector is left out, since a boot does not wait on it.
 */
const RUNTIME_HOSTS =
  /(^|\.)codesandbox\.io$|^data\.jsdelivr\.com$|\.execute-api\.[\w-]+\.amazonaws\.com$/;

/** The runtime template loads the bundler itself; the static one loads a per-preview subdomain
 *  of `sandpack-static-server.codesandbox.io`, which this does not match. */
const RUNTIME_BUNDLER = /^https:\/\/[\w-]+-sandpack\.codesandbox\.io\//;

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const REACT_ARTIFACT = [
  ':::artifact{identifier="e2e-short-react" type="react" title="Sum"}',
  'export default function App() {',
  '  const total = [2, 3].reduce((sum, value) => sum + value, 0);',
  '  return <h1>Sum is {total}</h1>;',
  '}',
  ':::',
].join('\n');

test('a short react type renders as a React artifact @scenario:short-react-type-renders-react-artifact', async ({
  page,
}) => {
  const conversationId = randomUUID();
  const userEmail = getE2EUser().email;
  const message: SeedMessage = {
    messageId: randomUUID(),
    parentMessageId: ROOT_PARENT,
    text: REACT_ARTIFACT,
    isCreatedByUser: false,
    sender: 'Assistant',
    model: 'mock-model-a',
  };

  try {
    await seedConversations(userEmail, [
      { conversationId, title: 'Short artifact type', updatedAt: new Date() },
    ]);
    await seedMessages(userEmail, conversationId, [message]);
    const misses = watchUpstream(page, RUNTIME_HOSTS);
    await page.goto(`/c/${conversationId}`, { timeout: 15000 });

    const messages = messagesView(page);
    const row = messages.getByRole('button', {
      name: /^Open artifact: Sum.*Opens as a rendered preview/,
    });
    await expect(row).toHaveCount(1);
    await expect(messages.getByText('React', { exact: true })).toBeVisible();

    await row.click();
    const panel = page.locator('#artifact-viewer');
    await expect(panel).toBeVisible();
    await expect(panel.locator('iframe')).toHaveAttribute('src', RUNTIME_BUNDLER);
    /** The download is named after the panel file, `App.tsx` on the React path. */
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', { name: 'Download Artifact', exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('Sum.tsx');

    /** A boot that times out leaves Sandpack's own retry in the panel, beside the frame, so a
     *  timed-out boot is retried rather than failed. */
    const preview = panel.locator('iframe').contentFrame();
    try {
      await expect(async () => {
        const retry = panel.getByRole('button', { name: 'Try again' });
        if (await retry.isVisible()) {
          await retry.click();
        }
        await expect(preview.getByText('Sum is 5', { exact: true })).toBeVisible({
          timeout: 30000,
        });
      }).toPass({ timeout: 100000 });
    } catch (error) {
      const unanswered = misses();
      if (unanswered.length === 0) {
        throw error;
      }
      skipUpstream("Sandpack's hosted runtime", unanswered);
    }
  } finally {
    await deleteMessagesByConversation([conversationId]);
    await deleteConversations([conversationId]);
  }
});
