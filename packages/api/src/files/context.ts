import { logger } from '@librechat/data-schemas';
import { FileSources, hasUnavailableFallbackText, mergeFileConfig } from 'librechat-data-provider';
import type { TFile, TurnDeliveryRouting, TurnFileConsumers } from 'librechat-data-provider';
import type { TokenCountFn } from '~/utils/text';
import type { ServerRequest } from '~/types';
import { processTextWithTokenLimit } from '~/utils/text';

/**
 * Stand-in text for a user turn that carries attachments but no typed message.
 * Anthropic and the Assistants API both reject empty user content, and files
 * that reach the model out-of-band (RAG, code environment) leave nothing else
 * in the turn, so the payload needs this minimal note. The stored message keeps
 * its empty text so the UI still renders the attachment on its own.
 */
export const ATTACHMENT_ONLY_TEXT = 'Please refer to the attached file(s).';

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
  tokenCountFn,
}: {
  attachments: readonly (Pick<TFile, 'text' | 'filename'> & {
    source?: string;
    llmDeliveryPath?: string;
  })[];
  req?: ServerRequest;
  tokenCountFn: TokenCountFn;
}): Promise<string | undefined> {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  const fileConfig = mergeFileConfig(req?.config?.fileConfig);
  const fileTokenLimit = req?.body?.fileTokenLimit ?? fileConfig.fileTokenLimit;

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
    if (hasTextDelivery && file.text) {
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
    }
  }

  if (resultText) {
    resultText += '\n```';
    return resultText;
  }

  return undefined;
}

type UnavailableFallbackFile = Pick<TFile, 'filename' | 'metadata'> & {
  file_id?: string;
  type?: string;
  text?: string | null;
  llmDeliveryPath?: string | null;
  embedded?: boolean | null;
};

/**
 * Formats a short note telling the model which attached file(s) lack readable text on
 * a turn where `textFallbackWithoutTools` applies and no turn tool can read them.
 */
export function extractUnavailableFallbackContext({
  attachments,
  routing,
  consumers,
}: {
  attachments: readonly UnavailableFallbackFile[];
  routing?: Partial<TurnDeliveryRouting>;
  consumers?: TurnFileConsumers;
}): string | undefined {
  if (!attachments.length || routing == null || consumers == null) {
    return undefined;
  }

  const notes: string[] = [];
  const seen = new Set<string>();
  for (const file of attachments) {
    if (!file.filename || !hasUnavailableFallbackText(routing, file, consumers)) {
      continue;
    }
    const dedupeKey = file.file_id || file.filename;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    const reason = file.metadata?.textExtractionWarning;
    const detail = reason ? ` (${reason})` : '';
    notes.push(
      `[Attachment note: "${file.filename}" is attached, but no readable text could be extracted from it${detail}.]`,
    );
  }

  return notes.length > 0 ? notes.join('\n') : undefined;
}

/**
 * Appends any unavailable-fallback attachment notes to `message.fileContext` in place
 * without triggering duplicate notes when `attachments` and `modelBoundRequestAttachments`
 * overlap.
 */
export function appendUnavailableFallbackContext({
  message,
  attachments,
  routing,
  consumers,
}: {
  message: { fileContext?: string };
  attachments: readonly UnavailableFallbackFile[];
  routing?: Partial<TurnDeliveryRouting>;
  consumers?: TurnFileConsumers;
}): void {
  const noteText = extractUnavailableFallbackContext({ attachments, routing, consumers });
  if (!noteText) {
    return;
  }
  const existing = message.fileContext;
  if (!existing) {
    message.fileContext = noteText;
    return;
  }
  const missingLines = noteText.split('\n').filter((line) => !existing.includes(line));
  if (missingLines.length > 0) {
    message.fileContext = `${existing}\n\n${missingLines.join('\n')}`;
  }
}
