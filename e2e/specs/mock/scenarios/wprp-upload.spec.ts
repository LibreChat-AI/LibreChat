import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { RAG_API_BASE, uniqueName } from '../helpers';
import type { RagEmbedRecord } from '../helpers';
import { loginAdmin, requestResult } from '../content-filters.helpers';

type UploadedFile = {
  file_id: string;
  filepath: string;
  source?: string;
};

const WPRP_SAMPLE = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>\n<WindowsPerformanceRecorder Version="1.0"><Profiles/></WindowsPerformanceRecorder>\n',
  'utf8',
);

async function deleteUploadedFiles(
  request: APIRequestContext,
  files: UploadedFile[],
): Promise<void> {
  if (files.length === 0) {
    return;
  }
  const token = await loginAdmin(request);
  const result = await requestResult(request, {
    path: '/api/files',
    token,
    method: 'DELETE',
    data: { files },
  });
  expect([200, 204], `file cleanup failed: ${result.text}`).toContain(result.status);
}

test('wprp file search upload infers application/xml and forwards original filename and MIME type to RAG @scenario:wprp-file-search-upload-preserves-filename-and-xml-mime', async ({
  request,
}) => {
  const token = await loginAdmin(request);
  const uploaded: UploadedFile[] = [];

  try {
    const fileId = randomUUID();
    const originalName = `${uniqueName('GeneralProfile_boot_modified')}.wprp`;
    const upload = await requestResult(request, {
      path: '/api/files',
      token,
      method: 'POST',
      multipart: {
        endpoint: 'agents',
        message_file: 'true',
        tool_resource: 'file_search',
        file_id: fileId,
        file: {
          name: encodeURIComponent(originalName),
          mimeType: 'application/octet-stream',
          buffer: WPRP_SAMPLE,
        },
      },
    });

    expect(upload.status, upload.text).toBe(200);
    const body = (upload.body ?? {}) as Record<string, unknown>;
    expect(body.filename).toBe(originalName);
    expect(body.type).toBe('application/xml');
    expect(body.embedded).toBe(true);
    if (typeof body.file_id === 'string' && typeof body.filepath === 'string') {
      uploaded.push({
        file_id: body.file_id,
        filepath: body.filepath,
        ...(typeof body.source === 'string' ? { source: body.source } : {}),
      });
    }

    const debugResponse = await request.get(`${RAG_API_BASE}/__debug/embedded`);
    expect(debugResponse.ok(), 'fake RAG server /__debug/embedded should respond').toBeTruthy();
    const { embedded } = (await debugResponse.json()) as { embedded: RagEmbedRecord[] };
    const record = embedded.find((entry) => entry.file_id === body.file_id);
    expect(record).toMatchObject({
      file_id: body.file_id,
      filename: originalName,
      mimeType: 'application/xml',
    });
  } finally {
    await deleteUploadedFiles(request, uploaded);
  }
});

test('unknown extension reported as application/octet-stream is rejected with 415 @scenario:unknown-octet-stream-upload-still-rejected', async ({
  request,
}) => {
  const token = await loginAdmin(request);
  const fileId = randomUUID();
  const name = `${uniqueName('opaque')}.unregisteredext`;

  const upload = await requestResult(request, {
    path: '/api/files',
    token,
    method: 'POST',
    multipart: {
      endpoint: 'agents',
      message_file: 'true',
      tool_resource: 'file_search',
      file_id: fileId,
      file: {
        name: encodeURIComponent(name),
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('opaque bytes', 'utf8'),
      },
    },
  });

  expect(upload.status, upload.text).toBe(415);
  expect(upload.text).toContain('Unsupported file type: application/octet-stream');
});
