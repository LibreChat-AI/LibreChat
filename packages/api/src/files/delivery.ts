import { v5 } from 'uuid';
import { logger } from '@librechat/data-schemas';
import { FileContext, isUUID } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { ToolEndCallbackMetadata } from '~/agents/handlers';
import type { MCPAttachmentEmitter } from '~/mcp/fileTransfer';
import type { SaveBase64ImageParams } from './images';
import type { Artifacts } from '~/mcp/types';
import type { ViewedPicture } from './view';
import { imageSaveFailure, withImageNotice } from './feedback';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getImageAttachmentContent } from './resize';
import { VIEWED_PICTURE_ARTIFACT_KEY } from './view';
import { getProviderImage } from './credentials';
import { isRemoteImageUrl } from '~/mcp/parsers';
import { isMcpImageToolName } from './watermark';
import { getEditSource } from './area/artifact';

/** Files already persisted by the tool. Keep them out of the serialized artifact. */
export const storedImages: unique symbol = Symbol('storedImages');

/** Any fixed UUID: it keeps the ids of viewed pictures apart from other name-based ids. */
const VIEWED_NAMESPACE = 'b3f0a1a5-6a0e-4c38-9f3d-5d1a5f0f7c21';
/** The viewed pictures of each answer, by the list its attachments are collected in. */
const viewedIds = new WeakMap<Promise<unknown>[], Set<string>>();

/**
 * Keeps a copy of a picture that an agent looked at, once per answer however often it is read. Its
 * id follows from the person, the answer and the picture, so an answer that goes on after a pause
 * finds it again. The model has the picture already and does not wait for this.
 */
function keepViewed(
  viewed: ViewedPicture,
  url: string,
  {
    req,
    metadata,
    ownership,
    toolCallId,
    artifactPromises,
    save,
    emit,
  }: Pick<
    Parameters<typeof deliverImages>[0],
    'req' | 'metadata' | 'ownership' | 'save' | 'emit'
  > & {
    toolCallId: string;
    artifactPromises: Promise<unknown>[];
  },
): void {
  const id = v5(`${req.user.id}:${metadata.run_id}:${viewed.sha256}`, VIEWED_NAMESPACE);
  const kept = viewedIds.get(artifactPromises) ?? new Set<string>();
  viewedIds.set(artifactPromises, kept);
  if (kept.has(id)) return;
  kept.add(id);
  artifactPromises.push(
    save(url, {
      req,
      file_id: id,
      filename: viewed.name,
      endpoint: metadata.provider,
      context: FileContext.viewed_image,
      size: { width: viewed.width, height: viewed.height },
    })
      .then((file) => {
        const attachment = {
          ...file,
          ...ownership,
          viewed: true,
          toolCallId,
          messageId: metadata.run_id,
          conversationId: metadata.thread_id,
        };
        emit(attachment);
        return attachment;
      })
      .catch((error) => {
        kept.delete(id);
        logger.error('Failed to keep a viewed picture', getSafeErrorMetadata(error));
        return null;
      }),
  );
}

/** Wait only for this call's images. A failed save must replace the tool's claim
 * that the user saw the picture before the model gets its next turn. */
export async function deliverImages({
  data,
  req,
  metadata,
  ownership,
  artifactPromises,
  queueGeneratedFile,
  save,
  createId,
  emit,
}: {
  data: {
    output: {
      name: string;
      tool_call_id: string;
      content: unknown;
      artifact?: Artifacts & {
        [storedImages]?: TFile[];
        [VIEWED_PICTURE_ARTIFACT_KEY]?: ViewedPicture;
      };
    };
    imageSaveError?: string;
    backgroundDelivery?: boolean;
  };
  req: SaveBase64ImageParams['req'];
  metadata: ToolEndCallbackMetadata & { provider?: string };
  /** The agent and step that looked at a picture, for a chat where a call id is used twice. */
  ownership?: { agentId?: string; stepId?: string };
  artifactPromises: Promise<unknown>[];
  queueGeneratedFile?: (file: Promise<TFile>, metadata: ToolEndCallbackMetadata) => void;
  save: (url: string, params: SaveBase64ImageParams) => Promise<TFile>;
  createId: () => string;
  emit: MCPAttachmentEmitter;
}): Promise<void> {
  const { output } = data;
  const { artifact, name, tool_call_id: toolCallId } = output;
  if (!artifact) return;
  const viewed = artifact[VIEWED_PICTURE_ARTIFACT_KEY];
  const shown = artifact.content?.[0];
  if (viewed && shown?.type === 'image_url') {
    keepViewed(viewed, shown.image_url.url, {
      req,
      metadata,
      ownership,
      toolCallId,
      artifactPromises,
      save,
      emit,
    });
    return;
  }
  const content = getImageAttachmentContent(artifact);
  if (!Array.isArray(content)) return;
  const saves: Promise<TFile | null>[] = [];
  const source = getEditSource(artifact);
  for (const [index, part] of content.entries()) {
    if (part?.type !== 'image_url') continue;
    // MCP links are references for the model. Only inline bytes are attachments.
    if (isMcpImageToolName(name) && isRemoteImageUrl(part.image_url?.url ?? '')) continue;
    const pending = (async () => {
      const params = {
        req,
        file_id: artifact.file_ids?.[index],
        filename: name + '_img_' + createId(),
        endpoint: metadata.provider,
        context: FileContext.image_generation,
        toolName: name,
        provider: getProviderImage(artifact),
        editedFrom: source?.file_id,
        parent: source?.image,
      };
      const saved = artifact[storedImages]?.[index];
      const saving = saved ? Promise.resolve(saved) : save(part.image_url.url, params);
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
