import { z } from 'zod';

/**
 * Limits of the area a message can select, checked on the server before anything is stored.
 * Not configurable: they are part of the request contract clients build against, and bound the
 * mask drawing and the size of the stored message.
 */
export const MAX_IMAGE_EDIT_SHAPES = 100;
export const MAX_IMAGE_EDIT_STROKE_POINTS = 1000;
export const MAX_IMAGE_EDIT_POINTS = 5000;

/** Why a turn that selects an area of an image was refused. */
export enum ImageEditErrorCode {
  invalid = 'image_edit_invalid',
  sourceNotFound = 'image_edit_source_not_found',
  unsupportedImage = 'image_edit_unsupported_image',
  imageTooLarge = 'image_edit_image_too_large',
  checkFailed = 'image_edit_check_failed',
  notQueueable = 'image_edit_not_queueable',
  /** The agent or the server cannot edit a selected area. */
  notSupported = 'image_edit_not_supported',
}

/** A position or length relative to the image as it is displayed. */
const unit = z.number().min(0).max(1);
const extent = z.number().gt(0).max(1);

export const imageEditShapeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('brush'),
    /** Brush diameter as a fraction of the image's shorter side. */
    size: extent,
    /** `[x, y]` pairs, fractions of the width and height. */
    points: z
      .array(z.tuple([unit, unit]))
      .min(1)
      .max(MAX_IMAGE_EDIT_STROKE_POINTS),
  }),
  z.object({
    type: z.literal('rect'),
    x: unit,
    y: unit,
    width: extent,
    height: extent,
  }),
]);

/** Room for the rounding of a rectangle drawn up to an edge. */
const EDGE_TOLERANCE = 1.001;

/** The area of one of the person's images that their message asks to change. */
export const imageEditSchema = z
  .object({
    file_id: z.string().min(1).max(256),
    shapes: z.array(imageEditShapeSchema).min(1).max(MAX_IMAGE_EDIT_SHAPES),
  })
  .superRefine(({ shapes }, context) => {
    let points = 0;
    for (const shape of shapes) {
      if (shape.type === 'brush') {
        points += shape.points.length;
      } else if (
        shape.x + shape.width > EDGE_TOLERANCE ||
        shape.y + shape.height > EDGE_TOLERANCE
      ) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'Rectangle outside the image' });
      }
    }
    if (points > MAX_IMAGE_EDIT_POINTS) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Too many points' });
    }
  });

export type TImageEditShape = z.infer<typeof imageEditShapeSchema>;
export type TImageEdit = z.infer<typeof imageEditSchema>;

/** Brush diameter in pixels for an image of `width` by `height`, matching the schema contract. */
export function brushDiameter(size: number, width: number, height: number): number {
  return size * Math.min(width, height);
}

/** Normalized half-width and half-height of a brush stroke for an image of `width` by `height`. */
export function brushRadii(
  size: number,
  width: number,
  height: number,
): { rx: number; ry: number } {
  if (width <= 0 || height <= 0) {
    return { rx: size / 2, ry: size / 2 };
  }
  const radius = brushDiameter(size, width, height) / 2;
  return { rx: radius / width, ry: radius / height };
}
