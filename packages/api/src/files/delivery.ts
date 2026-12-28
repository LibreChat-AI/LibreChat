import { logger } from '@librechat/data-schemas';
import { FileContext, isUUID } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { ToolEndCallbackMetadata } from '~/agents/handlers';
import type { MCPAttachmentEmitter } from '~/mcp/fileTransfer';
import type { SaveBase64ImageParams } from './images';
import type { Artifacts } from '~/mcp/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getImageAttachmentContent } from './resize';
import { imageSaveFailure } from '~/agents/tools';
import { getProviderImage } from './credentials';
import { isRemoteImageUrl } from '~/mcp/parsers';
import { isMcpImageToolName } from './watermark';
import { getEditSource } from './area/artifact';

/** A blank line separates the host notice (including any saved IDs) from
 * the MCP result already admitted by the tool output filter. */
export function withImageNotice(notice: string, name: string, content: unknown): string {
  if (!isMcpImageToolName(name)) return notice;
  let text = typeof content === 'string' ? content : '';
  if (Array.isArray(content)) {
    text = content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return text ? notice + '\n\n' + text : notice;
}

/** Wait only for this call's images. A failed save must replace the tool's claim
 * that the user saw the picture before the model gets its next turn. */
export async function deliverImages({
  data,
  req,
  metadata,
  artifactPromises,
  queueGeneratedFile,
  save,
  createId,
  emit,
}: {
  data: {
    output: { name: string; tool_call_id: string; content: unknown; artifact?: Artifacts };
    imageSaveError?: string;
    backgroundDelivery?: boolean;
  };
  req: SaveBase64ImageParams['req'];
  metadata: ToolEndCallbackMetadata & { provider?: string };
  artifactPromises: Promise<unknown>[];
  queueGeneratedFile?: (file: Promise<TFile>, metadata: ToolEndCallbackMetadata) => void;
  save: (url: string, params: SaveBase64ImageParams) => Promise<TFile>;
  createId: () => string;
  emit: MCPAttachmentEmitter;
}): Promise<void> {
  const { output } = data;
  const { artifact, name, tool_call_id: toolCallId } = output;
  if (!artifact) return;
  const content = getImageAttachmentContent(artifact);
  if (!Array.isArray(content)) return;
  const saves: Promise<TFile | null>[] = [];
  const source = getEditSource(artifact);
  for (const [index, part] of content.entries()) {
    if (part?.type !== 'image_url') continue;
    // MCP links are references for the model. Only inline bytes are attachments.
    if (isMcpImageToolName(name) && isRemoteImageUrl(part.image_url?.url ?? '')) continue;
    const pending = (async () => {
      const saving = save(part.image_url.url, {
        req,
        file_id: artifact.file_ids?.[index],
        filename: name + '_img_' + createId(),
        endpoint: metadata.provider,
        context: FileContext.image_generation,
        toolName: name,
        provider: getProviderImage(artifact),
        editedFrom: source?.file_id,
        parent: source?.image,
      });
      queueGeneratedFile?.(saving, metadata);
      const file = await saving;
      if (!file?.file_id) return null;
      const attachment = {
        ...file,
        toolCallId,
        messageId: metadata.run_id,
        conversationId: metadata.thread_id,
      };
      emit(attachment);
      return attachment;
    })().catch((error) => {
      logger.error('Failed to save generated image', getSafeErrorMetadata(error));
      return null;
    });
    saves.push(pending);
    artifactPromises.push(pending);
  }
  if (!saves.length) return;
  const files = await Promise.all(saves);
  if (!files.includes(null)) return;
  let notice = imageSaveFailure(files.some(Boolean));
  for (const file of files) {
    if (file && isUUID.safeParse(file.file_id).success) {
      notice += '\n' + 'generated_image_id: "' + file.file_id + '"';
    }
  }
  // Polls re-check the stored result against the current filter. Share only
  // the notice between simultaneous polls, never the first poll's text.
  data.imageSaveError = data.backgroundDelivery
    ? notice
    : withImageNotice(notice, name, output.content);
  output.content = data.imageSaveError;
  output.artifact = undefined;
}
