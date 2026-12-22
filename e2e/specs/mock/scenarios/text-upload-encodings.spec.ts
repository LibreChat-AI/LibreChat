import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { loginAdmin, requestResult } from '../content-filters.helpers';
import { MOCK_ENDPOINTS } from '../helpers';
import { withMongo } from '../db';

type UploadedFile = {
  file_id: string;
  filepath: string;
  source?: string;
  text?: string;
};

function toUtf16Be(text: string): Buffer {
  const buf = Buffer.from(text, 'utf16le');
  buf.swap16();
  return buf;
}

async function deleteUploadedFiles(
  request: APIRequestContext,
  token: string,
  files: UploadedFile[],
): Promise<void> {
  if (files.length === 0) {
    return;
  }
  const result = await requestResult(request, {
    path: '/api/files',
    token,
    method: 'DELETE',
    data: { files },
  });
  expect([200, 204], `file cleanup failed: ${result.text}`).toContain(result.status);
}

async function uploadTextAttachment(
  request: APIRequestContext,
  token: string,
  params: { fileId: string; name: string; mimeType: string; buffer: Buffer },
) {
  return requestResult(request, {
    path: '/api/files',
    token,
    method: 'POST',
    multipart: {
      endpoint: MOCK_ENDPOINTS[0].label,
      endpointType: 'custom',
      message_file: 'true',
      tool_resource: 'context',
      file_id: params.fileId,
      file: {
        name: params.name,
        mimeType: params.mimeType,
        buffer: params.buffer,
      },
    },
  });
}

test.describe('text attachment encoding detection', () => {
  test('UTF-16 and Latin-1 text uploads store decoded Unicode text @scenario:utf16-and-latin1-text-uploads-store-decoded-text', async ({
    request,
  }) => {
    const token = await loginAdmin(request);
    const uploaded: UploadedFile[] = [];

    const cases = [
      {
        name: `utf16le-${randomUUID()}.txt`,
        mimeType: 'text/plain',
        expected: 'Caf\u00e9 menu\nCODEWORD: papaya\n',
        buffer: Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('Caf\u00e9 menu\nCODEWORD: papaya\n', 'utf16le'),
        ]),
      },
      {
        name: `utf16be-${randomUUID()}.md`,
        mimeType: 'text/markdown',
        expected: '# Caf\u00e9 notes\nCODEWORD: mango\n',
        buffer: Buffer.concat([
          Buffer.from([0xfe, 0xff]),
          toUtf16Be('# Caf\u00e9 notes\nCODEWORD: mango\n'),
        ]),
      },
      {
        name: `latin1-${randomUUID()}.txt`,
        mimeType: 'text/plain',
        expected: 'Cr\u00e8me br\u00fbl\u00e9e\nCODEWORD: guava\n',
        buffer: Buffer.from('Cr\u00e8me br\u00fbl\u00e9e\nCODEWORD: guava\n', 'latin1'),
      },
    ];

    try {
      for (const item of cases) {
        const res = await uploadTextAttachment(request, token, {
          fileId: randomUUID(),
          name: item.name,
          mimeType: item.mimeType,
          buffer: item.buffer,
        });
        expect(res.status, res.text).toBe(200);
        const body = res.body as Partial<UploadedFile>;
        expect(typeof body.file_id).toBe('string');
        expect(typeof body.filepath).toBe('string');
        uploaded.push({
          file_id: body.file_id as string,
          filepath: body.filepath as string,
          ...(typeof body.source === 'string' ? { source: body.source } : {}),
        });
        expect(body.text).toBe(item.expected);

        const stored = await withMongo((db) =>
          db.collection<{ text?: string }>('files').findOne({ file_id: body.file_id }),
        );
        expect(stored?.text).toBe(item.expected);
      }
    } finally {
      await deleteUploadedFiles(request, token, uploaded);
    }
  });

  test('binary and UTF-32 payloads uploaded as plain text are refused with a clear error @scenario:unreadable-text-upload-is-rejected', async ({
    request,
  }) => {
    const token = await loginAdmin(request);
    const invalidPayloads = [
      {
        name: `binary-${randomUUID()}.txt`,
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
      },
      {
        name: `utf32-${randomUUID()}.txt`,
        buffer: Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]),
      },
    ];

    for (const payload of invalidPayloads) {
      const res = await uploadTextAttachment(request, token, {
        fileId: randomUUID(),
        name: payload.name,
        mimeType: 'text/plain',
        buffer: payload.buffer,
      });
      expect(res.status, res.text).toBe(400);
      const body = res.body as { message?: string };
      expect(body.message).toBe('com_error_files_unsupported_text_encoding');

      const count = await withMongo((db) =>
        db.collection('files').countDocuments({ filename: payload.name }),
      );
      expect(count).toBe(0);
    }
  });
});
