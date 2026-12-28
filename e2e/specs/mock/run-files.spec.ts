import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { FileContext } from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from './agents.helpers';
import {
  CODE_API_BASE,
  MOCK_ENDPOINTS,
  fetchJson,
  uniqueName,
  messagesView,
  requestJson,
  getAccessToken,
  getRagEmbedded,
  resetProvisioning,
  uploadViaLegacyOption,
  uploadViaUnifiedButton,
  getCodeProvisionedUploads,
  sendMessageAndWaitForCompletion,
} from './helpers';

function inputPdf(): string {
  const content = 'BT /F1 12 Tf 72 720 Td (Run file sharing input) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
}

/** The files the code service received with the first call whose code holds `marker`. */
async function execFileNames(page: Page, marker: string): Promise<string[] | undefined> {
  const response = await page.request.get(`${CODE_API_BASE}/__debug/uploads`);
  const { execs } = (await response.json()) as {
    execs: Array<{ code: string; fileNames: string[] }>;
  };
  return execs.find((exec) => exec.code.includes(marker))?.fileNames;
}

async function createAgent(
  page: Page,
  token: string,
  name: string,
  fields: Pick<AgentDetail, 'tools' | 'subagents'>,
  endpoint: (typeof MOCK_ENDPOINTS)[number] = MOCK_ENDPOINTS[1],
): Promise<AgentDetail> {
  return requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Run-scoped file sharing integration fixture.',
      instructions: 'Follow the test request exactly.',
      provider: endpoint.label,
      model: endpoint.model,
      ...fields,
    },
  });
}

async function selectAgent(page: Page, name: string): Promise<void> {
  const form = await openAgentBuilder(page);
  await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name }).click();
  await expect(form.getByLabel('Agent name')).toHaveValue(name);
  await form.getByRole('button', { name: 'Select agent' }).click();
}

test.describe('run-scoped subagent files', () => {
  test('shares an uploaded PDF lazily and keeps the published CSV usable after reload', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const label = uniqueName('publication');
    const inputName = `e2e-run-files-${label}.pdf`;
    const outputName = `e2e-run-files-${label}.csv`;
    const parentName = uniqueAgentName('E2E File Parent');
    let childId: string | undefined;
    let parentId: string | undefined;
    const cleanupFiles: TFile[] = [];

    try {
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const child = await createAgent(page, token, uniqueAgentName('E2E File Child'), {
        tools: ['file_search', 'execute_code'],
      });
      childId = child.id;
      const parent = await createAgent(page, token, parentName, {
        subagents: {
          enabled: true,
          allowSelf: false,
          shareFiles: true,
          agent_ids: [child.id],
        },
      });
      parentId = parent.id;
      await selectAgent(page, parentName);
      await resetProvisioning(page);

      const upload = await uploadViaUnifiedButton(page, {
        name: inputName,
        mimeType: 'application/pdf',
        content: inputPdf(),
      });
      expect(upload.ok()).toBeTruthy();
      const input = (await upload.json()) as TFile;
      cleanupFiles.push(input);
      expect(input.file_id).toBeTruthy();
      expect((await getRagEmbedded(page)).map((file) => file.file_id)).not.toContain(input.file_id);
      expect((await getCodeProvisionedUploads(page)).map((file) => file.filename)).not.toContain(
        inputName,
      );

      const admission = await sendMessageAndWaitForCompletion(
        page,
        `E2E_RUN_FILES:${child.id}:${label}`,
        { timeout: 90_000 },
      );
      const { conversationId } = (await admission.json()) as { conversationId: string };
      await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
        timeout: 30_000,
      });
      await expect(messagesView(page)).toContainText(`E2E run files complete ${label} file=`);
      await expect
        .poll(async () => (await getRagEmbedded(page)).map((file) => file.file_id))
        .toContain(input.file_id);
      await expect
        .poll(async () => (await getCodeProvisionedUploads(page)).map((file) => file.filename))
        .toContain(inputName);

      expect(await execFileNames(page, `E2E_RUN_FILE_ARTIFACT:${label}`)).toContain(inputName);

      const files = await fetchJson<TFile[]>(page, '/api/files', token);
      const published = files.find(
        (file) => file.filename === outputName && file.context === FileContext.run_artifact,
      );
      expect(published, 'publication must create a durable conversation file').toBeDefined();
      if (!published) throw new Error('Published CSV missing from durable files');
      cleanupFiles.push(published);
      expect(published.conversationId).toBe(conversationId);
      expect(published.metadata?.runFile).toMatchObject({
        agentId: child.id,
        inputFileIds: expect.arrayContaining([input.file_id]),
      });
      expect(published.metadata?.runFile?.executionId).toBeTruthy();
      expect(published.metadata?.runFile?.parentExecutionId).toBeTruthy();
      await expect(messagesView(page)).toContainText(
        `E2E run files complete ${label} file=${published.file_id}`,
      );

      const messages = await fetchJson<TMessage[]>(
        page,
        `/api/messages/${encodeURIComponent(conversationId)}`,
        token,
      );
      expect(
        messages.some((message) =>
          message.attachments?.some((attachment) =>
            'file_id' in attachment ? attachment.file_id === published.file_id : false,
          ),
        ),
      ).toBe(true);

      await page.reload();
      const downloadButton = messagesView(page).getByRole('button', {
        name: `Download ${outputName}`,
        exact: true,
      });
      await expect(downloadButton).toBeVisible({ timeout: 30_000 });
      const downloadPromise = page.waitForEvent('download');
      await downloadButton.click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(outputName);
      expect(await download.failure()).toBeNull();

      /* Reuse goes through the composer palette, which searches every file the
         user owns and attaches the chosen one to the draft. */
      await page.getByRole('button', { name: 'Attach and tools' }).click();
      const palette = page.getByRole('dialog', { name: 'Attach and tools' });
      await palette
        .getByRole('combobox', { name: 'Search tools, skills and servers', exact: true })
        .fill(outputName);
      const reuse = palette.locator(`[data-row-key="file:${published.file_id}"]`);
      await expect(reuse).toHaveCount(1);
      await reuse.click();
      await expect(
        page.getByTestId('composer-surface').getByRole('button', { name: outputName, exact: true }),
      ).toBeVisible();

      await sendMessageAndWaitForCompletion(
        page,
        `E2E_RUN_FILES_FOLLOWUP:${label}:${published.file_id}`,
        { timeout: 45_000 },
      );
      await expect(messagesView(page)).toContainText(`E2E run file followup ${published.file_id}`);
    } finally {
      if (cleanupFiles.length > 0) {
        await requestJson(page, {
          path: '/api/files',
          token: await getAccessToken(page),
          method: 'DELETE',
          body: { files: cleanupFiles },
        });
      }
      await cleanupAgent(page, parentId);
      await cleanupAgent(page, childId);
    }
  });

  test('retains private versions across inspection and overwrite and downloads both after reload @scenario:run-file-versions-download-after-reload', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const label = uniqueName('versions');
    const pdfName = `e2e-run-file-versions-${label}.pdf`;
    const csvName = `e2e-run-file-versions-${label}.csv`;
    const outputName = 'analysis.csv';
    const expectedFirst = 'version,total\n1,30\n';
    const expectedSecond = 'version,total\n2,35\n';
    const parentName = uniqueAgentName('E2E Version Parent');
    let childId: string | undefined;
    let parentId: string | undefined;
    const cleanupFiles: TFile[] = [];

    try {
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const child = await createAgent(page, token, uniqueAgentName('E2E Version Child'), {
        tools: ['file_search', 'execute_code'],
      });
      childId = child.id;
      const parent = await createAgent(page, token, parentName, {
        subagents: {
          enabled: true,
          allowSelf: false,
          shareFiles: true,
          agent_ids: [child.id],
        },
      });
      parentId = parent.id;
      await selectAgent(page, parentName);
      await resetProvisioning(page);

      for (const fixture of [
        { name: pdfName, mimeType: 'application/pdf', content: inputPdf() },
        { name: csvName, mimeType: 'text/csv', content: 'item,amount\nfirst,10\nsecond,20\n' },
      ]) {
        const upload = await uploadViaUnifiedButton(page, fixture);
        expect(upload.ok()).toBeTruthy();
        cleanupFiles.push((await upload.json()) as TFile);
      }
      const inputIds = cleanupFiles.map((file) => file.file_id);
      const admission = await sendMessageAndWaitForCompletion(
        page,
        `E2E_RUN_FILE_VERSIONS:${child.id}:${label}`,
        { timeout: 120_000 },
      );
      const { conversationId } = (await admission.json()) as { conversationId: string };
      await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
        timeout: 30_000,
      });
      await expect(messagesView(page)).toContainText(`E2E run file versions complete ${label}`);
      const proof = (await messagesView(page).innerText()).match(
        new RegExp(
          `E2E run file versions complete ${label} v1=([\\w.:-]+) v2=([\\w.:-]+) artifact_v1=([\\w.:-]+) artifact_v2=([\\w.:-]+)`,
        ),
      );
      expect(proof, 'parent must confirm both catalog references').not.toBeNull();
      if (!proof) throw new Error('Version publication proof missing');
      const [, firstFileId, secondFileId, firstArtifactId, secondArtifactId] = proof;
      expect(firstFileId).not.toBe(secondFileId);
      expect(firstArtifactId).not.toBe(secondArtifactId);

      const files = await fetchJson<TFile[]>(page, '/api/files', token);
      const published = files.filter(
        (file) =>
          file.conversationId === conversationId && file.context === FileContext.run_artifact,
      );
      cleanupFiles.push(...published);
      expect(published.map((file) => file.file_id).sort()).toEqual(
        [firstFileId, secondFileId].sort(),
      );
      const messages = await fetchJson<TMessage[]>(
        page,
        `/api/messages/${encodeURIComponent(conversationId)}`,
        token,
      );
      for (const file of published) {
        expect(file.filename).toBe(outputName);
        expect(file.metadata?.runFile).toMatchObject({
          agentId: child.id,
          parentAgentId: parent.id,
          inputFileIds: expect.arrayContaining(inputIds),
        });
        expect(file.metadata?.runFile?.executionId).toBeTruthy();
        expect(
          messages.some((message) =>
            message.attachments?.some((attachment) =>
              'file_id' in attachment ? attachment.file_id === file.file_id : false,
            ),
          ),
        ).toBe(true);
      }
      expect((await getRagEmbedded(page)).map((file) => file.file_id)).toContain(inputIds[0]);
      expect((await getCodeProvisionedUploads(page)).map((file) => file.filename)).toEqual(
        expect.arrayContaining([pdfName, csvName]),
      );
      const overwrittenSource = await page.request.get(
        `${CODE_API_BASE}/v1/download/e2e-run-file-versions-${label}/e2e-versioned-${label}`,
      );
      expect(overwrittenSource.ok()).toBeTruthy();
      expect(await overwrittenSource.text()).toBe(expectedSecond);

      await page.reload();
      await expect(
        messagesView(page).getByRole('button', { name: `Download ${outputName}`, exact: true }),
      ).toHaveCount(2, { timeout: 30_000 });
      /* After a reload both versions first render as pending placeholders and
         are swapped for artifact rows as their previews resolve, so a button
         picked by position can be replaced under the click. Each version is
         addressed by its own row once that row has settled. */
      const versions = [
        [firstFileId, expectedFirst],
        [secondFileId, expectedSecond],
      ];
      const rowOf = (fileId: string) =>
        messagesView(page).locator(`[data-artifact-trigger="tool-artifact-${fileId}"]`);
      for (const [fileId] of versions) {
        await expect(rowOf(fileId)).toBeVisible({ timeout: 30_000 });
      }
      for (const [fileId, expected] of versions) {
        const downloadButton = rowOf(fileId).locator('xpath=following-sibling::button[1]');
        await expect(downloadButton).toHaveAccessibleName(`Download ${outputName}`);
        const downloadPromise = page.waitForEvent('download');
        const responsePromise = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname.startsWith('/api/files/download/'),
        );
        await downloadButton.click();
        const [download, response] = await Promise.all([downloadPromise, responsePromise]);
        expect(response.ok()).toBeTruthy();
        expect(decodeURIComponent(new URL(response.url()).pathname.split('/').pop() ?? '')).toBe(
          fileId,
        );
        expect(download.suggestedFilename()).toBe(outputName);
        expect(await download.failure()).toBeNull();
        expect(await readFile(await download.path(), 'utf8')).toBe(expected);
      }
    } finally {
      if (cleanupFiles.length > 0) {
        await requestJson(page, {
          path: '/api/files',
          token: await getAccessToken(page),
          method: 'DELETE',
          body: { files: cleanupFiles },
        });
      }
      await cleanupAgent(page, parentId);
      await cleanupAgent(page, childId);
    }
  });

  test('hands a subagent a file uploaded to the code environment @scenario:subagent-reads-code-environment-upload', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const label = uniqueName('codeupload');
    const fileName = `e2e-code-upload-${label}.csv`;
    const parents = [
      { key: 'coder', tools: ['execute_code'] },
      { key: 'plain', tools: [] },
    ];
    const agentIds: string[] = [];
    let uploaded: TFile | undefined;

    try {
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const child = await createAgent(
        page,
        token,
        uniqueAgentName('E2E Code Child'),
        { tools: ['execute_code'] },
        MOCK_ENDPOINTS[0],
      );
      agentIds.push(child.id);
      await resetProvisioning(page);

      for (const { key, tools } of parents) {
        const name = uniqueAgentName(`E2E Code ${key}`);
        const parent = await createAgent(
          page,
          token,
          name,
          {
            tools,
            subagents: {
              enabled: true,
              allowSelf: false,
              shareFiles: true,
              agent_ids: [child.id],
            },
          },
          MOCK_ENDPOINTS[0],
        );
        agentIds.push(parent.id);
        await page.goto('/c/new');
        await selectAgent(page, name);

        if (!uploaded) {
          const upload = await uploadViaLegacyOption(page, 'Upload to code environment', {
            name: fileName,
            mimeType: 'text/csv',
            content: 'city,rows\nturin,1\n',
          });
          expect(upload.ok()).toBeTruthy();
          uploaded = (await upload.json()) as TFile;
        } else {
          /* Only an agent with code execution offers the destination, so the other one
             attaches the file that already holds its code reference. */
          await page.getByRole('button', { name: 'Attach and tools' }).click();
          const palette = page.getByRole('dialog', { name: 'Attach and tools' });
          await palette
            .getByRole('combobox', { name: 'Search tools, skills and servers', exact: true })
            .fill(fileName);
          await palette.locator(`[data-row-key="file:${uploaded.file_id}"]`).click();
          await expect(
            page
              .getByTestId('composer-surface')
              .getByRole('button', { name: fileName, exact: true }),
          ).toBeVisible();
        }

        await sendMessageAndWaitForCompletion(
          page,
          `E2E_SUBAGENT_CODE:${child.id}:${label}-${key}:${fileName}`,
          { timeout: 90_000 },
        );
        await expect(messagesView(page)).toContainText(
          `E2E subagent code complete ${label}-${key}`,
        );
        for (const call of [`CHILD:${label}-${key}`, `CHILD:${label}-${key}:again`]) {
          await expect
            .poll(() => execFileNames(page, call), { message: call, timeout: 30_000 })
            .toContain(fileName);
        }
      }
    } finally {
      if (uploaded) {
        await requestJson(page, {
          path: '/api/files',
          token: await getAccessToken(page),
          method: 'DELETE',
          body: { files: [uploaded] },
        });
      }
      for (const agentId of agentIds.reverse()) {
        await cleanupAgent(page, agentId);
      }
    }
  });
});
