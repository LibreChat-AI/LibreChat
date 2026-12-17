import { expect, test } from '@playwright/test';
import {
  CODE_API_BASE,
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  uniqueName,
  messagesView,
  getCodeExecs,
  selectMockEndpoint,
  resetProvisioning,
  enableCodeInterpreter,
  uploadViaUnifiedButton,
  getCodeProvisionedUploads,
  sendMessageAndWaitForCompletion,
} from '../helpers';

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

test('a conversation continues running code after the Code API rejects an oversized attachment with HTTP 413 @scenario:oversized-code-attachment-skipped-without-aborting-turns', async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
  await resetProvisioning(page);
  await enableCodeInterpreter(page);

  const oversizedName = `${uniqueName('oversized')}.pdf`;
  const smallName = `${uniqueName('notes')}.csv`;

  const failRule = await page.request.post(`${CODE_API_BASE}/__debug/fail-uploads`, {
    data: { filename: oversizedName, status: 413, persistent: true },
  });
  expect(failRule.ok()).toBeTruthy();

  const oversizedUpload = await uploadViaUnifiedButton(page, {
    name: oversizedName,
    mimeType: 'application/pdf',
    content: '%PDF-1.4\n% oversized stub\n',
  });
  expect(oversizedUpload.ok()).toBeTruthy();

  const smallUpload = await uploadViaUnifiedButton(page, {
    name: smallName,
    mimeType: 'text/csv',
    content: 'k,v\na,1\n',
  });
  expect(smallUpload.ok()).toBeTruthy();

  await expect(
    page.getByTestId('composer-tray').getByRole('button', { name: smallName }),
  ).toBeVisible({ timeout: 15000 });

  const turn1Token = uniqueName('turn1');
  await sendMessageAndWaitForCompletion(page, `E2E_EXECUTE_CODE:${turn1Token}`);

  await expect(
    messagesView(page).getByText(`E2E execute_code complete: ${turn1Token}`),
  ).toBeVisible();
  await expect(messagesView(page).getByText(`"${oversizedName}"`).first()).toBeVisible();
  await expect(messagesView(page).getByText(/Failed to provision/)).toHaveCount(0);
  await expect
    .poll(async () => (await getCodeProvisionedUploads(page)).map((u) => u.filename), {
      timeout: 15000,
    })
    .toContain(smallName);
  expect((await getCodeProvisionedUploads(page)).map((u) => u.filename)).not.toContain(
    oversizedName,
  );
  const afterFirstTurn = (await (
    await page.request.get(`${CODE_API_BASE}/__debug/uploads`)
  ).json()) as {
    failedUploadAttempts: Array<{ filename: string; status: number; path: string }>;
  };
  const firstTurnFailures = afterFirstTurn.failedUploadAttempts.filter(
    (attempt) => attempt.filename === oversizedName && attempt.status === 413,
  );
  expect(firstTurnFailures.length).toBeGreaterThan(0);

  const turn2Token = uniqueName('turn2');
  await sendMessageAndWaitForCompletion(page, `E2E_EXECUTE_CODE:${turn2Token}`);

  await expect(
    messagesView(page).getByText(`E2E execute_code complete: ${turn2Token}`),
  ).toBeVisible();
  await expect(messagesView(page).getByText(/Failed to provision/)).toHaveCount(0);
  await expect
    .poll(async () => (await getCodeExecs(page)).length, { timeout: 15000 })
    .toBeGreaterThanOrEqual(2);
  const afterSecondTurn = (await (
    await page.request.get(`${CODE_API_BASE}/__debug/uploads`)
  ).json()) as {
    failedUploadAttempts: Array<{ filename: string; status: number; path: string }>;
  };
  const secondTurnFailures = afterSecondTurn.failedUploadAttempts.filter(
    (attempt) => attempt.filename === oversizedName && attempt.status === 413,
  );
  expect(secondTurnFailures).toHaveLength(firstTurnFailures.length);
});
