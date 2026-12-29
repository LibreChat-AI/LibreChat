import { logger } from '@librechat/data-schemas';
import { FileSources, mergeFileConfig, hasModelReadableText } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { SentAttachmentHandler } from './encode/utils';
import type { TokenCountFn } from '~/utils/text';
import type { TurnCaller } from '~/agents/scope';
import type { RequestBody } from '~/types';
import { processTextWithTokenLimit } from '~/utils/text';

/** The body may lower the configured limit on file text tokens, never raise it. */
export type TextCaller = TurnCaller & { body?: Pick<RequestBody, 'fileTokenLimit'> };

/**
 * Stand-in text for a user turn that carries attachments but no typed message.
 * Some providers reject empty user content, and files
 * that reach the model out-of-band (RAG, code environment) leave nothing else
 * in the turn, so the payload needs this minimal note. The stored message keeps
 * its empty text so the UI still renders the attachment on its own.
 */
export const ATTACHMENT_ONLY_TEXT = 'Please refer to the attached file(s).';

/**
 * Names the files of a message that the model gets no content of, because only tools open them.
 * The notes of those tools list every file of the chat; this tells which message brought which.
 * Built from the message alone, so it reads the same on every later turn.
 */
export function describeToolFiles(
  files: readonly ({ filename?: string; llmDeliveryPath?: string | null } | null | undefined)[],
): string | undefined {
  const names = files.flatMap((file) =>
    file?.llmDeliveryPath === 'none' && file.filename ? [JSON.stringify(file.filename)] : [],
  );
  return names.length ? `Files attached to this message: ${names.join(', ')}` : undefined;
}

/**
 * Title-generation input for a turn the user sent without typing anything.
 * Immediate title timing runs before any response exists, so the attachment
 * filenames are the only conversation-specific signal available; without them
 * the title model is prompted with an empty string and invents a topic.
 */
export function getAttachmentTitleText(files?: TFile[] | null): string {
  if (!files?.length) {
    return '';
  }

  const filenames = files.map((file) => file.filename).filter(Boolean);
  return filenames.length > 0 ? `Attached file(s): ${filenames.join(', ')}` : '';
}

/**
 * The file token limit for one request. A conversation may ask for less than the configured
 * limit, never more: the configured limit is the upper bound. Without a usable value from the
 * request, the configured limit applies.
 */
export function resolveFileTokenLimit(
  requested: number | string | undefined,
  configured: number | undefined,
): number | undefined {
  const value = typeof requested === 'string' && requested.trim() ? Number(requested) : requested;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return configured;
  }
  return configured == null ? value : Math.min(value, configured);
}

/**
 * Extracts text context from attachments and returns formatted text.
 * This handles text that was already extracted from files (OCR, transcriptions, document text, etc.)
 * @param params - The parameters object
 * @param params.attachments - Array of file attachments
 * @param params.req - Express request object for config access
 * @param params.tokenCountFn - Function to count tokens in text
 * @returns The formatted file context text, or undefined if no text found
 */
export async function extractFileContext({
  attachments,
  req,
  onSentFile,
  tokenCountFn,
}: {
  attachments: readonly (Pick<TFile, 'text' | 'textFormat' | 'filename'> & {
    file_id?: string;
    source?: string;
    llmDeliveryPath?: string;
  })[];
  req?: TextCaller;
  /** Receives each file whose text is in the result. */
  onSentFile?: SentAttachmentHandler;
  tokenCountFn: TokenCountFn;
}): Promise<string | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  const fileConfig = mergeFileConfig(req?.config?.fileConfig);
  const fileTokenLimit = resolveFileTokenLimit(
    req?.body?.fileTokenLimit,
    fileConfig.fileTokenLimit,
  );

  if (!fileTokenLimit) {
    // If no token limit, return undefined (no processing)
    return undefined;
  }

  let resultText = '';

  for (const file of attachments) {
    const source = file.source ?? FileSources.local;
    if (file.llmDeliveryPath === 'none') {
      continue;
    }

    const hasTextDelivery = file.llmDeliveryPath === 'text' || source === FileSources.text;
    if (hasTextDelivery && hasModelReadableText(file) && file.text) {
      const { text: limitedText, wasTruncated } = await processTextWithTokenLimit({
        text: file.text,
        tokenLimit: fileTokenLimit,
        tokenCountFn,
      });

      if (wasTruncated) {
        logger.debug(
          `[extractFileContext] Text content truncated for file: ${file.filename} due to token limits`,
        );
      }

      resultText += `${!resultText ? 'Attached document(s):\n```md' : '\n\n---\n\n'}# "${file.filename}"\n${limitedText}\n`;
      onSentFile?.(file);
    }
  }

  if (resultText) {
    resultText += '\n```';
    return resultText;
  }

  return undefined;
}
