import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { FileContext } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import { CODE_API_BASE, RAG_API_BASE } from '../helpers';
import { loginAdmin } from '../content-filters.helpers';

const provider = 'Mock Provider B';
const model = 'mock-model-b';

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
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/** How the caller gets the answer. Only Responses offers the background. */
const MODES = { stream: 'streamed', json: 'as JSON', background: 'in the background' };
type Mode = keyof typeof MODES;

interface Route {
  path: string;
  event: string;
  modes: Mode[];
  body: (text: string, fileId: string) => object;
}

const ROUTES: Record<string, Route> = {
  completions: {
    path: '/api/agents/v1/chat/completions',
    event: 'event: attachment',
    modes: ['stream', 'json'],
    body: (text, fileId) => ({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text },
            { type: 'file', file: { file_id: fileId } },
          ],
        },
      ],
    }),
  },
  responses: {
    path: '/api/agents/v1/responses',
    event: 'event: librechat:attachment',
    modes: ['stream', 'json', 'background'],
    body: (text, fileId) => ({
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text },
            { type: 'input_file', file_id: fileId },
          ],
        },
      ],
    }),
  },
};

for (const [route, { path, event, modes, body }] of Object.entries(ROUTES)) {
  for (const mode of modes) {
    test(`a subagent reads the caller's file and publishes its own on ${route}, ${MODES[mode]} @scenario:api-run-files`, async ({
      request,
    }) => {
      test.setTimeout(120_000);
      const label = randomUUID().replaceAll('-', '');
      const inputName = `e2e-run-files-${label}.pdf`;
      const outputName = `e2e-run-files-${label}.csv`;
      const headers = { Authorization: `Bearer ${await loginAdmin(request)}` };
      const paths: string[] = [];
      const files: TFile[] = [];
      const listFiles = async () =>
        (await (await request.get('/api/files', { headers })).json()) as TFile[];
      const createAgent = async (data: object) => {
        const response = await request.post('/api/agents', {
          headers,
          data: { name: `Run files ${label}`, provider, model, model_parameters: {}, ...data },
        });
        expect(response.status(), await response.text()).toBe(201);
        const { id } = (await response.json()) as { id: string };
        paths.push(`/api/agents/${id}`);
        return id;
      };

      try {
        const child = await createAgent({ tools: ['file_search', 'execute_code'] });
        const parent = await createAgent({
          tools: [],
          subagents: { enabled: true, allowSelf: false, shareFiles: true, agent_ids: [child] },
        });
        const created = await request.post('/api/api-keys', { headers, data: { name: label } });
        expect(created.status()).toBe(201);
        const key = (await created.json()) as { id: string; key: string };
        paths.push(`/api/api-keys/${key.id}`);
        const upload = await request.post('/api/files', {
          headers,
          multipart: {
            endpoint: provider,
            endpointType: 'custom',
            message_file: 'true',
            file_id: randomUUID(),
            file: { name: inputName, mimeType: 'application/pdf', buffer: Buffer.from(inputPdf()) },
          },
        });
        expect(upload.ok(), await upload.text()).toBe(true);
        const input = (await upload.json()) as TFile;
        files.push(input);

        const caller = { Authorization: `Bearer ${key.key}` };
        const response = await request.post(path, {
          headers: caller,
          data: {
            model: parent,
            stream: mode === 'stream',
            ...(mode === 'background' ? { background: true, store: true } : {}),
            ...body(`E2E_RUN_FILES:${child}:${label}`, input.file_id),
          },
          timeout: 90_000,
        });
        let answer = await response.text();
        expect(response.status(), answer).toBe(mode === 'background' ? 202 : 200);
        if (mode === 'background') {
          const { id } = JSON.parse(answer) as { id: string };
          await expect
            .poll(
              async () => {
                answer = await (await request.get(`${path}/${id}`, { headers: caller })).text();
                return (JSON.parse(answer) as { status: string }).status;
              },
              { timeout: 90_000 },
            )
            .not.toMatch(/^(queued|in_progress)$/);
        }

        const published = (await listFiles()).find(
          (file) => file.filename === outputName && file.context === FileContext.run_artifact,
        );
        expect(published, `nothing was published: ${answer.slice(-1500)}`).toBeDefined();
        if (!published) return;
        files.push(published);
        expect(published.metadata?.runFile).toMatchObject({
          agentId: child,
          parentAgentId: parent,
          inputFileIds: expect.arrayContaining([input.file_id]),
        });

        const { uploads } = (await (
          await request.get(`${CODE_API_BASE}/__debug/uploads`)
        ).json()) as { uploads: { filename: string }[] };
        expect(uploads.map((file) => file.filename)).toContain(inputName);
        const { embedded } = (await (
          await request.get(`${RAG_API_BASE}/__debug/embedded`)
        ).json()) as { embedded: { file_id: string }[] };
        expect(embedded.map((file) => file.file_id)).toContain(input.file_id);

        if (mode !== 'stream') {
          expect(answer).toContain(`E2E run files complete ${label} file=${published.file_id}`);
          return;
        }
        const attachments = answer.split('\n\n').filter((frame) => frame.startsWith(event));
        expect(attachments).toHaveLength(1);
        expect(attachments[0]).toContain(published.file_id);
        expect(attachments[0]).toContain(`call_e2e_run_files_${label}_delegate`);
      } finally {
        if (files.length) await request.delete('/api/files', { headers, data: { files } });
        for (const item of paths) await request.delete(item, { headers, failOnStatusCode: false });
      }
    });
  }
}
