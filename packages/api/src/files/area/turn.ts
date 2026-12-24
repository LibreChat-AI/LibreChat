import { logger } from '@librechat/data-schemas';
import { ImageEditErrorCode, imageEditSchema } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { TImageEdit } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Provider limits of the source image, checked before anything decodes it. */
export const MAX_AREA_SOURCE_BYTES: number = 50 * 1024 * 1024;
export const MAX_AREA_SOURCE_PIXELS = 25_000_000;
/** The longest side the mask can be drawn at. */
export const MAX_AREA_SOURCE_SIDE = 32_767;
export const AREA_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export interface AreaSourceFile {
  file_id: string;
  type?: string;
  bytes?: number;
  width?: number;
  height?: number;
  tenantId?: string | null;
}

export interface ImageAreaDeps {
  getFiles: (filter: { user: string; file_id: string }) => Promise<AreaSourceFile[] | null>;
  getMessages: (
    filter: { user: string; conversationId: string; messageId: string },
    select: string,
  ) => Promise<Array<{ imageEdit?: unknown }> | null>;
}

export interface ImageAreaOwner {
  id: string;
  tenantId?: string;
}

/** The area of the current turn as the server checked it. */
export type ImageArea = { ok: true; edit: TImageEdit } | { ok: false; code: ImageEditErrorCode };

/** A symbol, so no request body can supply an area that skipped the checks. */
const IMAGE_AREA: unique symbol = Symbol('imageArea');

type AreaRequest = object & { [IMAGE_AREA]?: ImageArea };

export function getImageArea(req?: object | null): ImageArea | undefined {
  return (req as AreaRequest | null | undefined)?.[IMAGE_AREA];
}

/** What the turn's user message stores, so a retry edits the same area. */
export function imageAreaMessageFields(
  req?: object | null,
  turn?: { isEdited?: boolean; isCompaction?: boolean },
): { imageEdit?: TImageEdit } {
  const area = getImageArea(req);
  /* An edited or compaction turn saves no new request of the person's. */
  return area?.ok && !turn?.isEdited && !turn?.isCompaction ? { imageEdit: area.edit } : {};
}

/** Whether `value` selects an area of an image that belongs to `user`. */
export async function checkImageArea(
  value: unknown,
  user: ImageAreaOwner,
  getFiles: ImageAreaDeps['getFiles'],
): Promise<ImageArea> {
  const parsed = imageEditSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, code: ImageEditErrorCode.invalid };
  }
  const edit = parsed.data;
  const [file] = (await getFiles({ user: user.id, file_id: edit.file_id })) ?? [];
  if (!file || (file.tenantId ?? undefined) !== (user.tenantId ?? undefined)) {
    return { ok: false, code: ImageEditErrorCode.sourceNotFound };
  }
  if (!file.type || !AREA_SOURCE_TYPES.has(file.type) || !file.width || !file.height) {
    return { ok: false, code: ImageEditErrorCode.unsupportedImage };
  }
  if (
    (file.bytes ?? 0) > MAX_AREA_SOURCE_BYTES ||
    Math.max(file.width, file.height) > MAX_AREA_SOURCE_SIDE ||
    file.width * file.height > MAX_AREA_SOURCE_PIXELS
  ) {
    return { ok: false, code: ImageEditErrorCode.imageTooLarge };
  }
  return { ok: true, edit };
}

/**
 * Admits a chat turn's area before the model runs. A new message brings its own; a replayed one
 * (regenerate, continue) uses what was stored on it, whatever the request says.
 */
export function createImageAreaGate({ getFiles, getMessages }: ImageAreaDeps) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const user = req.user as ImageAreaOwner | undefined;
    const { imageEdit, conversationId, overrideParentMessageId: replayed } = req.body ?? {};
    const isReplay = typeof replayed === 'string' && replayed.length > 0;
    if (!user || (!isReplay && imageEdit == null)) {
      next();
      return;
    }
    try {
      let value: unknown = imageEdit;
      if (isReplay) {
        value = undefined;
        if (typeof conversationId === 'string') {
          const filter = { user: user.id, conversationId, messageId: replayed };
          const [message] = (await getMessages(filter, 'imageEdit')) ?? [];
          value = message?.imageEdit;
        }
      }
      if (value == null) {
        next();
        return;
      }
      const area = await checkImageArea(value, user, getFiles);
      if (!area.ok) {
        res.status(400).json({ code: area.code, error: 'The image area cannot be edited' });
        return;
      }
      (req as AreaRequest)[IMAGE_AREA] = area;
      next();
    } catch (error) {
      logger.error('[imageArea] Failed to check the image area', getSafeErrorMetadata(error));
      res.status(500).json({
        code: ImageEditErrorCode.checkFailed,
        error: 'The image area could not be checked',
      });
    }
  };
}

/**
 * For the intakes of a running turn (steer, queued turn), which carry no area: refuses it, so a
 * selection is never dropped and the change then made to the whole image.
 */
export function rejectImageArea(req: Request, res: Response, next: NextFunction): void {
  if (req.body?.imageEdit == null) {
    next();
    return;
  }
  res.status(400).json({
    code: ImageEditErrorCode.notQueueable,
    error: 'An image area cannot be added to a running response',
  });
}

/**
 * Restores the area of a turn that was paused for approval, checking it again. A failed check is
 * kept, so the approved tool call is refused rather than editing the whole image.
 */
export async function restoreImageArea(
  req: Request,
  stored: unknown,
  getFiles: ImageAreaDeps['getFiles'],
): Promise<void> {
  const user = req.user as ImageAreaOwner | undefined;
  if (!user || stored == null) {
    return;
  }
  try {
    (req as AreaRequest)[IMAGE_AREA] = await checkImageArea(stored, user, getFiles);
  } catch (error) {
    logger.error('[imageArea] Failed to restore the image area', getSafeErrorMetadata(error));
    (req as AreaRequest)[IMAGE_AREA] = { ok: false, code: ImageEditErrorCode.checkFailed };
  }
}
