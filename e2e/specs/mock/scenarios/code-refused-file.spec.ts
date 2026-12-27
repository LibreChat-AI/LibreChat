import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { TFile } from 'librechat-data-provider';
import {
  uniqueName,
  getCodeExecs,
  replyPrompt,
  messagesView,
  CODE_API_BASE,
  NEW_CHAT_PATH,
  MOCK_ENDPOINTS,
  selectMockEndpoint,
  resetProvisioning,
  enableCodeInterpreter,
  uploadViaUnifiedButton,
  sendMessageAndWaitForCompletion,
} from '../helpers';
import { loginAdmin } from '../content-filters.helpers';
import { inputPdf } from '../pdf.helpers';

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

/** Two providers whose uploads leave the destination open, so the code tool gets the file. */
const providers = [MOCK_ENDPOINTS[1], { label: 'Mock Provider C', model: 'mock-model-c' }];

for (const endpoint of providers) {
  test(`${endpoint.label} still answers when the code service refuses a file`, async ({ page }) => {
    test.setTimeout(180000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, endpoint);
    await resetProvisioning(page);
    await enableCodeInterpreter(page);

    const older = `${uniqueName('older')}.csv`;
    const refused = `${uniqueName('refused')}.csv`;
    const rule = await page.request.post(`${CODE_API_BASE}/__debug/fail-uploads`, {
      data: { filename: refused, status: 500, persistent: true },
    });
    expect(rule.ok()).toBeTruthy();

    const file = { mimeType: 'text/csv', content: 'k,v\na,1\n' };
    expect((await uploadViaUnifiedButton(page, { ...file, name: older })).ok()).toBeTruthy();
    await sendMessageAndWaitForCompletion(page, replyPrompt('first turn'));
    expect((await uploadViaUnifiedButton(page, { ...file, name: refused })).ok()).toBeTruthy();
    await sendMessageAndWaitForCompletion(page, `E2E_EXEC_UPLOADED:${refused}`);

    /** The model got a failed tool result that names the file, and went on to answer. */
    const messages = messagesView(page);
    const expectAnswer = async () => {
      await expect(messages.getByText(`E2E code exec complete: ${refused}`)).toBeVisible({
        timeout: 30000,
      });
      await expect(
        messages.getByText(new RegExp(`This tool was not run\\..*"${refused}"`)).first(),
      ).toBeVisible();
      await expect(messages.getByText(/could not complete this request/)).toHaveCount(0);
      await expect(messages.getByText(/Failed to provision/)).toHaveCount(0);
    };
    await expectAnswer();
    expect(await getCodeExecs(page)).toHaveLength(0);

    /** The same after a reload, from what was saved. */
    await page.reload();
    await expectAnswer();
  });
}

const COMPLETIONS = '/api/agents/v1/chat/completions';
const RESPONSES = '/api/agents/v1/responses';

/** The same for an API caller, whose file reaches the code tool of the subagent it is shared with. */
for (const { name, path, background } of [
  { name: 'completions', path: COMPLETIONS, background: false },
  { name: 'responses', path: RESPONSES, background: false },
  { name: 'background responses', path: RESPONSES, background: true },
]) {
  test(`an agent called through ${name} still answers when the code service refuses a file`, async ({
    request,
  }) => {
    test.setTimeout(120_000);
    const headers = { Authorization: `Bearer ${await loginAdmin(request)}` };
    const label = randomUUID().replaceAll('-', '');
    const filename = `e2e-run-files-${label}.pdf`;
    const cleanup: string[] = [];
    let file: TFile | undefined;
    const createAgent = async (data: object) => {
      const response = await request.post('/api/agents', {
        headers,
        data: {
          name: `Refused file ${label}`,
          provider: MOCK_ENDPOINTS[1].label,
          model: MOCK_ENDPOINTS[1].model,
          model_parameters: {},
          ...data,
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      const { id } = (await response.json()) as { id: string };
      cleanup.push(`/api/agents/${id}`);
      return id;
    };
    try {
      const child = await createAgent({ tools: ['file_search', 'execute_code'] });
      const model = await createAgent({
        tools: [],
        subagents: { enabled: true, allowSelf: false, shareFiles: true, agent_ids: [child] },
      });
      const created = await request.post('/api/api-keys', { headers, data: { name: label } });
      expect(created.status()).toBe(201);
      const key = (await created.json()) as { id: string; key: string };
      cleanup.push(`/api/api-keys/${key.id}`);
      const rule = await request.post(`${CODE_API_BASE}/__debug/fail-uploads`, {
        data: { filename, status: 500, persistent: true },
      });
      expect(rule.ok()).toBeTruthy();
      const upload = await request.post('/api/files', {
        headers,
        multipart: {
          endpoint: MOCK_ENDPOINTS[1].label,
          endpointType: 'custom',
          message_file: 'true',
          file_id: randomUUID(),
          file: { name: filename, mimeType: 'application/pdf', buffer: Buffer.from(inputPdf()) },
        },
      });
      expect(upload.ok(), await upload.text()).toBe(true);
      file = (await upload.json()) as TFile;

      const caller = { Authorization: `Bearer ${key.key}` };
      const { file_id } = file;
      const text = `E2E_RUN_FILES:${child}:${label}`;
      const input =
        path === RESPONSES
          ? {
              input: [
                {
                  role: 'user',
                  content: [
                    { type: 'input_text', text },
                    { type: 'input_file', file_id },
                  ],
                },
              ],
              ...(background ? { background: true, store: true } : {}),
            }
          : {
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text },
                    { type: 'file', file: { file_id } },
                  ],
                },
              ],
            };
      const response = await request.post(path, {
        headers: caller,
        data: { model, stream: false, ...input },
        timeout: 90_000,
      });
      let answer = await response.text();
      expect(response.status(), answer).toBe(background ? 202 : 200);
      if (background) {
        const { id } = JSON.parse(answer) as { id: string };
        await expect
          .poll(
            async () => {
              answer = await (await request.get(`${path}/${id}`, { headers: caller })).text();
              return (JSON.parse(answer) as { status: string }).status;
            },
            { timeout: 60_000 },
          )
          .toBe('completed');
      }
      /** The fake model repeats the failed tool result it was given. */
      expect(answer).toContain('child code was refused');
      expect(answer).toMatch(new RegExp(`This tool was not run\\..*${filename}`));
      expect(answer).not.toContain('Failed to provision');
    } finally {
      for (const url of cleanup) await request.delete(url, { headers });
      if (file) {
        const { file_id, filepath, source } = file;
        await request.delete('/api/files', {
          headers,
          data: { files: [{ file_id, filepath, source }] },
        });
      }
    }
  });
}
