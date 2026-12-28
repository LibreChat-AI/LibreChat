import { logger } from '@librechat/data-schemas';
import {
  IMAGE_WATERMARK_COLORS,
  IMAGE_WATERMARK_OVERLAY_POSITIONS,
  IMAGE_WATERMARK_POSITIONS,
  IMAGE_WATERMARK_SIZES,
  getWatermarkLanguages,
  isImageWatermarkUserConfigurable,
  isWatermarkLanguageCode,
  toWatermarkPosition,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkPosition,
  ImageWatermarkSize,
  TImageWatermarkConfig,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';

export type WatermarkPatch = {
  enabled: boolean;
  color?: ImageWatermarkColor;
  size?: ImageWatermarkSize;
  position?: ImageWatermarkPosition;
  language?: string;
};

export type ParseWatermarkPatchResult =
  | { ok: true; watermark: WatermarkPatch }
  | { ok: false; error: 'invalid' };

export type ApplyWatermarkResult =
  | {
      ok: true;
      attachments: Array<Record<string, unknown>>;
      watermark: Record<string, unknown>;
    }
  | { ok: false; error: 'not_found' | 'invalid' };

export function parseWatermarkPatch(body: unknown): ParseWatermarkPatchResult {
  if (body == null || typeof body !== 'object') {
    return { ok: false, error: 'invalid' };
  }
  const { enabled, color, size, position, language } = body as Record<string, unknown>;
  if (typeof enabled !== 'boolean') {
    return { ok: false, error: 'invalid' };
  }
  const next: WatermarkPatch = { enabled };
  if (color !== undefined) {
    if (
      typeof color !== 'string' ||
      !(IMAGE_WATERMARK_COLORS as readonly string[]).includes(color)
    ) {
      return { ok: false, error: 'invalid' };
    }
    next.color = color as ImageWatermarkColor;
  }
  if (size !== undefined) {
    if (typeof size !== 'string' || !(IMAGE_WATERMARK_SIZES as readonly string[]).includes(size)) {
      return { ok: false, error: 'invalid' };
    }
    next.size = size as ImageWatermarkSize;
  }
  if (position !== undefined) {
    if (
      typeof position !== 'string' ||
      (!(IMAGE_WATERMARK_POSITIONS as readonly string[]).includes(position) &&
        !(IMAGE_WATERMARK_OVERLAY_POSITIONS as readonly string[]).includes(position))
    ) {
      return { ok: false, error: 'invalid' };
    }
    next.position = toWatermarkPosition(position);
  }
  if (language !== undefined) {
    if (!isWatermarkLanguageCode(language)) {
      return { ok: false, error: 'invalid' };
    }
    next.language = language;
  }
  return { ok: true, watermark: next };
}

export function applyWatermarkToAttachments(
  attachments: Array<Record<string, unknown>> | null | undefined,
  fileId: string,
  watermarkPatch: { enabled?: unknown } & Record<string, unknown>,
): ApplyWatermarkResult {
  if (
    typeof fileId !== 'string' ||
    !fileId ||
    watermarkPatch == null ||
    typeof watermarkPatch !== 'object'
  ) {
    return { ok: false, error: 'invalid' };
  }
  if (typeof watermarkPatch.enabled !== 'boolean') {
    return { ok: false, error: 'invalid' };
  }
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { ok: false, error: 'not_found' };
  }

  let found = false;
  let savedWatermark: Record<string, unknown> | null = null;
  const next = attachments.map((attachment) => {
    if (!attachment || attachment.file_id !== fileId) {
      return attachment;
    }
    found = true;
    const previous =
      attachment.watermark && typeof attachment.watermark === 'object'
        ? (attachment.watermark as Record<string, unknown>)
        : {};
    const merged = {
      ...previous,
      ...watermarkPatch,
      enabled: watermarkPatch.enabled,
    };
    savedWatermark = merged;
    return {
      ...attachment,
      watermark: merged,
    };
  });

  if (!found || savedWatermark == null) {
    return { ok: false, error: 'not_found' };
  }
  return { ok: true, attachments: next, watermark: savedWatermark };
}

type WatermarkRequest = Request & {
  user?: { id: string };
  config?: {
    fileConfig?: { imageGeneration?: { watermark?: TImageWatermarkConfig } };
    interfaceConfig?: unknown;
  };
};

type MessageRecord = {
  conversationId?: string;
  attachments?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
};

export function createUpdateMessageWatermarkHandler(deps: {
  getMessages: (
    filter: { messageId: string; user: string },
    select: string,
  ) => Promise<MessageRecord[] | null | undefined>;
  updateMessage: (
    userId: string,
    update: {
      messageId: string;
      attachments?: Array<Record<string, unknown>>;
      files?: Array<Record<string, unknown>>;
    },
  ) => Promise<
    | {
        attachments?: Array<Record<string, unknown>>;
        files?: Array<Record<string, unknown>>;
      }
    | null
    | undefined
  >;
  applyForcedRetention?: (args: {
    ctx: { userId: string; interfaceConfig?: unknown };
    conversationId: string;
    messageId: string;
  }) => Promise<unknown>;
}) {
  return async function updateMessageWatermark(
    req: WatermarkRequest,
    res: Response,
  ): Promise<void> {
    try {
      const { conversationId, messageId } = req.params;
      const { file_id: fileId, ...rest } = (req.body ?? {}) as Record<string, unknown>;

      const parsed = parseWatermarkPatch(rest);
      if (!parsed.ok) {
        res.status(400).json({ error: 'invalid' });
        return;
      }
      const watermark = req.config?.fileConfig?.imageGeneration?.watermark;
      if (
        watermark?.enabled !== true ||
        !isImageWatermarkUserConfigurable(watermark?.userConfigurable)
      ) {
        res.status(403).json({ error: 'not_configurable' });
        return;
      }
      const languages = getWatermarkLanguages(watermark?.text);
      if (parsed.watermark.language && !languages.includes(parsed.watermark.language)) {
        res.status(400).json({ error: 'invalid' });
        return;
      }
      if (typeof fileId !== 'string' || !fileId) {
        res.status(400).json({ error: 'invalid' });
        return;
      }

      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const message = (
        await deps.getMessages({ messageId, user: userId }, 'conversationId attachments files')
      )?.[0];
      if (!message || message.conversationId !== conversationId) {
        res.status(404).json({ error: 'Message not found' });
        return;
      }

      const attachmentsResult = applyWatermarkToAttachments(
        message.attachments,
        fileId,
        parsed.watermark,
      );
      const filesResult = applyWatermarkToAttachments(message.files, fileId, parsed.watermark);
      if (!attachmentsResult.ok && !filesResult.ok) {
        const error =
          attachmentsResult.error === 'invalid' || filesResult.error === 'invalid'
            ? 'invalid'
            : 'not_found';
        res.status(error === 'invalid' ? 400 : 404).json({ error });
        return;
      }

      const attachments = attachmentsResult.ok
        ? attachmentsResult.attachments
        : message.attachments;
      const files = filesResult.ok ? filesResult.attachments : message.files;
      let watermarkState: Record<string, unknown> = parsed.watermark;
      if (filesResult.ok) {
        watermarkState = filesResult.watermark;
      }
      if (attachmentsResult.ok) {
        watermarkState = attachmentsResult.watermark;
      }

      const updated = await deps.updateMessage(userId, {
        messageId,
        ...(attachments != null ? { attachments } : {}),
        ...(files != null ? { files } : {}),
      });

      if (deps.applyForcedRetention) {
        await deps.applyForcedRetention({
          ctx: { userId, interfaceConfig: req.config?.interfaceConfig },
          conversationId,
          messageId,
        });
      }

      res.status(200).json({
        messageId,
        conversationId,
        file_id: fileId,
        watermark: watermarkState,
        attachments: updated?.attachments ?? attachments,
        files: updated?.files ?? files,
      });
    } catch (error) {
      logger.error('[messages] Error updating message watermark:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}
