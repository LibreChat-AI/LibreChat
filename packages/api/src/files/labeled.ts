import sharp from 'sharp';
import { logger } from '@librechat/data-schemas';
import {
  FileContext,
  IMAGE_WATERMARK_COLORS,
  IMAGE_WATERMARK_SIZES,
  getWatermarkLanguages,
  resolvePublicImageWatermarkConfig,
  toWatermarkPosition,
} from 'librechat-data-provider';
import type { TImageWatermarkConfig } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { Readable } from 'stream';
import type { ApplyImageWatermarkOptions, WatermarkedImageBuffer } from './watermark';
import { applyImageWatermark } from './watermark';

const DEFAULT_LABELED_IMAGE_MAX_BYTES = 512 * 1024 * 1024;

export function streamToBuffer(
  stream: Readable,
  maxBytes: number = DEFAULT_LABELED_IMAGE_MAX_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error('File is too large'));
        return;
      }
      chunks.push(buffer);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function defaultContentDisposition(filename: string, download: boolean): string {
  const disposition = download ? 'attachment' : 'inline';
  const encoded = encodeURIComponent(filename);
  return `${disposition}; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encoded}`;
}

type LabeledFile = {
  filename?: string;
  type?: string;
  context?: string;
  source?: string;
  filepath?: string;
};

export function createLabeledImageReadFile(deps: {
  getStrategyFunctions: (source?: string | null) => {
    getDownloadStream?: (req: Request, path: string) => Promise<Readable> | Readable;
  };
  resolveDownloadPath: (file: LabeledFile) => string | undefined | null;
}) {
  return async function readLabeledImageFile(req: Request, file: LabeledFile): Promise<Buffer> {
    const { getDownloadStream } = deps.getStrategyFunctions(file.source);
    if (!getDownloadStream) {
      throw new Error('File source cannot be read');
    }
    const stream = await getDownloadStream(req, deps.resolveDownloadPath(file) || '');
    return streamToBuffer(stream);
  };
}

type LabeledRequest = Request & {
  config?: { fileConfig?: { imageGeneration?: { watermark?: TImageWatermarkConfig } } };
  fileAccess?: { file?: LabeledFile };
  shareFile?: LabeledFile;
};

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function createLabeledImageHandler(deps: {
  readFile: (req: LabeledRequest, file: LabeledFile) => Promise<Buffer>;
  applyImageWatermark?: (
    buffer: Buffer,
    watermark?: ApplyImageWatermarkOptions,
  ) => Promise<WatermarkedImageBuffer>;
  getContentDisposition?: (filename: string, disposition: 'inline' | 'attachment') => string;
}) {
  const apply = deps.applyImageWatermark ?? applyImageWatermark;

  return async function labeledImageHandler(req: LabeledRequest, res: Response): Promise<void> {
    try {
      const watermark = req.config?.fileConfig?.imageGeneration?.watermark;
      const publicConfig = resolvePublicImageWatermarkConfig(watermark);
      if (!publicConfig.enabled || !publicConfig.userConfigurable) {
        res.status(404).json({ message: 'Labeled images are not available' });
        return;
      }

      const file = req.fileAccess?.file ?? req.shareFile;
      if (!file) {
        res.status(404).json({ message: 'File not found' });
        return;
      }
      if (
        file.context !== FileContext.image_generation ||
        typeof file.type !== 'string' ||
        !file.type.startsWith('image/')
      ) {
        res.status(404).json({ message: 'Labeled images are not available' });
        return;
      }

      const languages = getWatermarkLanguages(watermark?.text);
      const fallbackLanguage =
        publicConfig.language !== 'auto' && languages.includes(publicConfig.language)
          ? publicConfig.language
          : (languages[0] ?? 'en');
      const language = pickEnum(req.query.language, languages, fallbackLanguage);
      const color = pickEnum(req.query.color, IMAGE_WATERMARK_COLORS, publicConfig.color);
      const size = pickEnum(req.query.size, IMAGE_WATERMARK_SIZES, publicConfig.size);
      const position = toWatermarkPosition(
        typeof req.query.position === 'string' ? req.query.position : publicConfig.position,
      );

      const storageBuffer = await deps.readFile(req, file);
      const labeled = await apply(storageBuffer, {
        ...watermark,
        enabled: true,
        userConfigurable: true,
        color,
        size,
        position,
        language,
      });
      const composedBuffer =
        labeled.type === 'image/png'
          ? labeled.buffer
          : await sharp(labeled.buffer).png().toBuffer();

      const download = req.query.download === '1' || req.query.download === 'true';
      const baseName = (file.filename || 'image').replace(/\.[^.]+$/, '');
      const filename = download ? `${baseName}-labeled.png` : file.filename || 'image';
      const disposition = download ? 'attachment' : 'inline';
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        deps.getContentDisposition
          ? deps.getContentDisposition(filename, disposition)
          : defaultContentDisposition(filename, download),
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(composedBuffer);
    } catch (error) {
      logger.error('[files] labeled image failed:', error);
      if (!res.headersSent) {
        res.status(500).json({ message: 'Labeled image failed' });
      }
    }
  };
}
