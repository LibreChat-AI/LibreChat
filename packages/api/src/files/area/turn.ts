import { addAbortSignal } from 'node:stream';
import { isFileDeleting, logger } from '@librechat/data-schemas';
import {
  Constants,
  FileSources,
  ImageEditErrorCode,
  imageEditSchema,
} from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { TImageEdit } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import type { ImageAreaConfig } from './capability';
import { imageAreaTools, isImageAreaOff } from './capability';
import { configuredRequestBudget } from '~/utils/timeouts';
import { animatedWebP, areaStorageError } from './stream';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveDownloadPath } from '~/storage/path';
import { coversPixels } from '../pictures/draw';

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
/** The storage the image tools can read an original from. */
export const AREA_SOURCE_STORAGE: ReadonlySet<string> = new Set([
  FileSources.local,
  FileSources.s3,
  FileSources.cloudfront,
  FileSources.azure_blob,
  FileSources.firebase,
]);

export interface AreaSourceFile {
  file_id: string;
  type?: string;
  bytes?: number;
  width?: number;
  height?: number;
  tenantId?: string | null;
  source?: string | null;
  filepath?: string;
  storageKey?: string;
  expiredAt?: Date | string | null;
  storageOperations?: { deleting?: unknown; deletionPending?: unknown } | null;
}

export interface ImageAreaDeps {
  getStrategyFunctions?: (source: string) => {
    getDownloadStream?: (
      req: Request,
      path: string,
      options: { signal: AbortSignal },
    ) => Promise<Readable>;
  };
  getFiles: (filter: { user: string; file_id: string }) => Promise<AreaSourceFile[] | null>;
  getMessages: (
    filter: { user: string; conversationId: string; messageId: string },
    select: string,
  ) => Promise<Array<{ imageEdit?: unknown; parentMessageId?: string | null }> | null>;
}

export interface ImageAreaOwner {
  id: string;
  tenantId?: string;
}

/** The area of the current turn as the server checked it. */
export type ImageArea = { ok: true; edit: TImageEdit } | { ok: false; code: ImageEditErrorCode };

/** A symbol, so no request body can supply an area that skipped the checks. */
const IMAGE_AREA: unique symbol = Symbol('imageArea');
const areaTools = new WeakMap<object, string[]>();

type AreaRequest = object & { [IMAGE_AREA]?: ImageArea };

type ConfiguredRequest = Request & {
  config?: ImageAreaConfig & Pick<AppConfig, 'timeouts' | 'fileStrategy'>;
};

/** The agent the turn runs, as the endpoint options load it. */
type TurnAgent = Promise<{ tools?: string[] | null } | null | undefined>;

export function getImageArea(req?: object | null): ImageArea | undefined {
  return (req as AreaRequest | null | undefined)?.[IMAGE_AREA];
}

export function getImageAreaTools(req?: object | null): string[] | undefined {
  return req ? areaTools.get(req) : undefined;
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
  storage?: {
    req: ConfiguredRequest;
    getStrategyFunctions: ImageAreaDeps['getStrategyFunctions'] | null;
  },
): Promise<ImageArea> {
  const parsed = imageEditSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, code: ImageEditErrorCode.invalid };
  }
  const edit = parsed.data;
  const [file] = (await getFiles({ user: user.id, file_id: edit.file_id })) ?? [];
  if (
    !file ||
    (file.tenantId ?? undefined) !== (user.tenantId ?? undefined) ||
    isFileDeleting(file) ||
    (file.expiredAt != null && new Date(file.expiredAt).getTime() <= Date.now())
  ) {
    return { ok: false, code: ImageEditErrorCode.sourceNotFound };
  }
  if (
    !file.type ||
    !AREA_SOURCE_TYPES.has(file.type) ||
    !file.width ||
    !file.height ||
    (file.source && !AREA_SOURCE_STORAGE.has(file.source))
  ) {
    return { ok: false, code: ImageEditErrorCode.unsupportedImage };
  }
  if (
    (file.bytes ?? 0) > MAX_AREA_SOURCE_BYTES ||
    Math.max(file.width, file.height) > MAX_AREA_SOURCE_SIDE ||
    file.width * file.height > MAX_AREA_SOURCE_PIXELS
  ) {
    return { ok: false, code: ImageEditErrorCode.imageTooLarge };
  }
  /* A mask with nothing selected would still start a run the person pays for. */
  if (!(await coversPixels(edit.shapes, file.width, file.height))) {
    return { ok: false, code: ImageEditErrorCode.invalid };
  }
  // A paused turn already passed admission. On approval the tool checks the
  // actual bytes again, so a second storage probe would only risk losing approval.
  if (file.type === 'image/webp' && storage?.getStrategyFunctions !== null) {
    const source = file.source || storage?.req.config?.fileStrategy || FileSources.local;
    const download = storage?.getStrategyFunctions?.(source).getDownloadStream;
    if (!storage || !download || !file.filepath) {
      return { ok: false, code: ImageEditErrorCode.checkFailed };
    }
    const probe = new AbortController();
    try {
      const path = resolveDownloadPath({ filepath: file.filepath, storageKey: file.storageKey });
      const { signal } = configuredRequestBudget(storage.req.config, 'imageFetchMs', probe.signal);
      const stream = await download(storage.req, path, { signal });
      if (await animatedWebP(addAbortSignal(signal, stream))) {
        return { ok: false, code: ImageEditErrorCode.unsupportedImage };
      }
    } catch (error) {
      return { ok: false, code: areaStorageError(error, source) };
    } finally {
      // Closing a checksum stream can leave the underlying S3 response open.
      probe.abort();
    }
  }
  return { ok: true, edit };
}

/**
 * The one decision on a turn's area, asked by admission, replay and resume; the tools act on its
 * answer. A chosen area is applied or the request is refused, so the whole image is never edited
 * in its place.
 */
export async function decideImageArea(
  req: Request,
  value: unknown,
  getFiles: ImageAreaDeps['getFiles'],
  getStrategyFunctions?: ImageAreaDeps['getStrategyFunctions'] | null,
): Promise<ImageArea> {
  const { config } = req as ConfiguredRequest;
  /* A second model answering beside the first is not known to take an area. */
  if (isImageAreaOff(config) || req.body?.addedConvo != null) {
    return { ok: false, code: ImageEditErrorCode.notSupported };
  }
  const agent = await (req.body?.endpointOption?.agent as TurnAgent | undefined);
  if (!agent) {
    return { ok: false, code: ImageEditErrorCode.checkFailed };
  }
  const tools = imageAreaTools(agent.tools, config);
  if (!tools.length) {
    return { ok: false, code: ImageEditErrorCode.notSupported };
  }
  const checked = await checkImageArea(value, req.user as ImageAreaOwner, getFiles, {
    req,
    getStrategyFunctions,
  });
  if (checked.ok) {
    areaTools.set(req, tools);
  }
  return checked;
}

/**
 * The message a replayed turn answers again, found the way the client finds that message: an
 * edited or continued reply answers its own parent, a regeneration the named one. `undefined`
 * when the chat holds no such message, as after a send that failed before it was saved.
 */
async function findReplayed(
  req: Request,
  user: ImageAreaOwner,
  getMessages: ImageAreaDeps['getMessages'],
): Promise<{ imageEdit?: unknown } | undefined> {
  const { editedContent, responseMessageId, overrideParentMessageId, overrideConvoId } = req.body;
  /* The chat the client class loads, which an override names before its divider. */
  const conversationId =
    typeof overrideConvoId === 'string' && overrideConvoId
      ? overrideConvoId.split(Constants.COMMON_DIVIDER)[0]
      : req.body.conversationId;
  const find = async (messageId: unknown) => {
    if (typeof conversationId !== 'string' || typeof messageId !== 'string' || !messageId) {
      return undefined;
    }
    const filter = { user: user.id, conversationId, messageId };
    return (await getMessages(filter, 'imageEdit parentMessageId'))?.[0];
  };
  if (!editedContent) {
    return find(overrideParentMessageId);
  }
  const reply = await find(responseMessageId);
  return find(reply?.parentMessageId);
}

function refuse(res: Response, code: ImageEditErrorCode): void {
  res
    .status(code === ImageEditErrorCode.checkFailed ? 500 : 400)
    .json({ code, error: 'The image area cannot be edited' });
}

/**
 * Admits a chat turn's area before the model runs. A new message brings its own; a replayed one
 * (regenerate, edited or continued reply) uses what was stored on it, whatever the request says.
 * One that was never saved brings it again, checked like a new one. Nothing tells the server
 * that such a message had an area when the request leaves it out, so the client sends it.
 */
export function createImageAreaGate({
  getFiles,
  getMessages,
  getStrategyFunctions,
}: ImageAreaDeps) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const user = req.user as ImageAreaOwner | undefined;
    const { imageEdit, editedContent, overrideParentMessageId: replayed } = req.body ?? {};
    const isReplay = Boolean(editedContent) || (typeof replayed === 'string' && replayed !== '');
    if (!user || (!isReplay && imageEdit == null)) {
      next();
      return;
    }
    try {
      const stored = isReplay ? await findReplayed(req, user, getMessages) : undefined;
      const value: unknown = stored ? stored.imageEdit : imageEdit;
      if (value == null) {
        /* A saved message takes no new area, so one it cannot honor is refused, not dropped. */
        if (imageEdit != null) {
          refuse(res, ImageEditErrorCode.invalid);
          return;
        }
        next();
        return;
      }
      const area = await decideImageArea(req, value, getFiles, getStrategyFunctions);
      if (!area.ok) {
        refuse(res, area.code);
        return;
      }
      (req as AreaRequest)[IMAGE_AREA] = area;
      next();
    } catch (error) {
      logger.error('[imageArea] Failed to check the image area', getSafeErrorMetadata(error));
      refuse(res, ImageEditErrorCode.checkFailed);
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
  if (isImageAreaOff((req as ConfiguredRequest).config)) {
    refuse(res, ImageEditErrorCode.notSupported);
    return;
  }
  res.status(400).json({
    code: ImageEditErrorCode.notQueueable,
    error: 'An image area cannot be added to a running response',
  });
}

/**
 * Restores the area of a turn that was paused for approval, deciding it again. A refusal is kept,
 * so the approved tool call is refused rather than editing the whole image.
 */
export async function restoreImageArea(
  req: Request,
  stored: unknown,
  getFiles: ImageAreaDeps['getFiles'],
): Promise<void> {
  if (!req.user || stored == null) {
    return;
  }
  try {
    (req as AreaRequest)[IMAGE_AREA] = await decideImageArea(req, stored, getFiles, null);
  } catch (error) {
    logger.error('[imageArea] Failed to restore the image area', getSafeErrorMetadata(error));
    (req as AreaRequest)[IMAGE_AREA] = { ok: false, code: ImageEditErrorCode.checkFailed };
  }
}
