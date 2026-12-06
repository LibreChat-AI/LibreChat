import { FileSources } from 'librechat-data-provider';

import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

import {
  extractFileContext,
  extractUnavailableFallbackContext,
  appendUnavailableFallbackContext,
} from './context';

const makeReq = () =>
  ({
    body: { fileTokenLimit: 1000 },
    config: { fileConfig: {} },
  }) as ServerRequest;

const countTokens = (text: string) => text.length;

describe('extractFileContext', () => {
  it('should skip files with llmDeliveryPath "none"', async () => {
    const file = {
      filename: 'hidden.txt',
      source: FileSources.text,
      text: 'do not include this',
      llmDeliveryPath: 'none',
    } as IMongoFile;

    await expect(
      extractFileContext({ attachments: [file], req: makeReq(), tokenCountFn: countTokens }),
    ).resolves.toBeUndefined();
  });

  it('should include legacy text-source files with undefined llmDeliveryPath', async () => {
    const file = {
      filename: 'legacy.txt',
      source: FileSources.text,
      text: 'legacy text',
    } as IMongoFile;

    const result = await extractFileContext({
      attachments: [file],
      req: makeReq(),
      tokenCountFn: countTokens,
    });

    expect(result).toContain('# "legacy.txt"');
    expect(result).toContain('legacy text');
  });

  it('should include standard-storage files with text and llmDeliveryPath "text"', async () => {
    const file = {
      filename: 'stored.txt',
      source: FileSources.local,
      text: 'stored extracted text',
      llmDeliveryPath: 'text',
    } as IMongoFile;

    const result = await extractFileContext({
      attachments: [file],
      req: makeReq(),
      tokenCountFn: countTokens,
    });

    expect(result).toContain('# "stored.txt"');
    expect(result).toContain('stored extracted text');
  });
});

describe('unavailable fallback context notes', () => {
  const fallbackRouting = {
    endpointConfig: {
      defaultLLMDeliveryPath: { fallback: 'none' as const },
      textFallbackWithoutTools: true,
    },
    endpointType: undefined,
    provider: 'openAI',
    model: 'gpt-4o',
  };

  it('formats a note when a none-routed readable file has no fallback text and no turn tool', () => {
    const file = {
      file_id: 'scan-1',
      filename: 'scan.pdf',
      type: 'application/pdf',
      llmDeliveryPath: 'none' as const,
      metadata: {
        destinationChosen: false,
        textExtractionWarning:
          'No readable text could be extracted from this file. It may be scanned or image-only.',
      },
    };

    const note = extractUnavailableFallbackContext({
      attachments: [file],
      routing: fallbackRouting,
      consumers: { executeCode: false, fileSearch: false },
    });

    expect(note).toBe(
      '[Attachment note: "scan.pdf" is attached, but no readable text could be extracted from it (No readable text could be extracted from this file. It may be scanned or image-only.).]',
    );
  });

  it('omits notes when a turn tool can read the file or textFallbackWithoutTools is disabled', () => {
    const file = {
      file_id: 'scan-1',
      filename: 'scan.pdf',
      type: 'application/pdf',
      llmDeliveryPath: 'none' as const,
      metadata: { destinationChosen: false },
    };

    expect(
      extractUnavailableFallbackContext({
        attachments: [file],
        routing: fallbackRouting,
        consumers: { executeCode: true, fileSearch: false },
      }),
    ).toBeUndefined();

    expect(
      extractUnavailableFallbackContext({
        attachments: [file],
        routing: {
          ...fallbackRouting,
          endpointConfig: {
            ...fallbackRouting.endpointConfig,
            textFallbackWithoutTools: false,
          },
        },
        consumers: { executeCode: false, fileSearch: false },
      }),
    ).toBeUndefined();
  });

  it('appends notes once without duplicating overlapping attachments', () => {
    const file = {
      file_id: 'scan-1',
      filename: 'scan.pdf',
      type: 'application/pdf',
      llmDeliveryPath: 'none' as const,
      metadata: { destinationChosen: false },
    };
    const message: { fileContext?: string } = {
      fileContext: 'Attached document(s):\n```md\n# "notes.txt"\nhi\n```',
    };

    appendUnavailableFallbackContext({
      message,
      attachments: [file],
      routing: fallbackRouting,
      consumers: { executeCode: false, fileSearch: false },
    });
    appendUnavailableFallbackContext({
      message,
      attachments: [file],
      routing: fallbackRouting,
      consumers: { executeCode: false, fileSearch: false },
    });

    expect(message.fileContext).toContain('# "notes.txt"');
    expect(message.fileContext?.match(/scan\.pdf/g)).toHaveLength(1);
  });
});
