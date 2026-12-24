import sharp from 'sharp';
import type { TImageEdit } from 'librechat-data-provider';
import type { ImageAreaConfig } from './capability';
import { imageAreaTools, resolveToolArea } from './capability';
import { drawArea, drawMask, readAreaImage } from './render';
import { MAX_AREA_SOURCE_BYTES, getImageArea } from './turn';
import { ToolInputError } from '~/tools/format';

/** Sent with a marked copy, after the prompt the model wrote. */
export const MARKED_AREA_NOTE =
  'The second image is a copy of the first one with the area to change tinted red. Change only that area of the first image, and return it without the red tint.';

type AreaRequest = object & { config?: ImageAreaConfig };

/** A tool call that edits the turn's source image, with the area it has to apply. */
export interface AreaCall {
  edit: TImageEdit;
  mode: 'mask' | 'marked';
  /** The requested image IDs with the source first, where providers apply a mask. */
  ids: string[];
}

/**
 * The area a call of `toolName` on `ids` must apply. Only a call that names the turn's source
 * gets it, so the area never lands on another image.
 */
export function planAreaEdit(
  req: AreaRequest | undefined,
  toolName: string,
  ids: string[] | undefined,
): AreaCall | undefined {
  const area = getImageArea(req);
  if (!area || !ids?.length) {
    return undefined;
  }
  if (!area.ok) {
    throw new ToolInputError(
      `The selected image area cannot be applied (${area.code}). Do not edit the image; tell the user.`,
    );
  }
  const { file_id } = area.edit;
  const mode = resolveToolArea(toolName, req?.config);
  if (mode === 'none' || !ids.includes(file_id)) {
    return undefined;
  }
  return { edit: area.edit, mode, ids: [file_id, ...ids.filter((id) => id !== file_id)] };
}

/** Tells the model which image the user selected an area of. It never sees the area itself. */
export function imageAreaToolContext(
  req: AreaRequest | undefined,
  tools: readonly string[],
): string {
  const area = getImageArea(req);
  const names = area?.ok ? imageAreaTools(tools, req?.config) : [];
  if (!area?.ok || !names.length) {
    return '';
  }
  return `The user selected an area of image ${area.edit.file_id} and asks for a change there. Make it with ${names.map((name) => `\`${name}\``).join(' or ')}, listing that ID in \`image_ids\`. The selected area is applied for you: describe only the change.`;
}

export interface AreaInput {
  buffer: Buffer;
  type: string;
  filename: string;
}

export interface AreaInputs {
  /** The source, and for a marked edit its marked copy, in the order to send them. */
  images: AreaInput[];
  mask?: AreaInput;
  note?: string;
}

/** A copy of the image with the selected area tinted red. */
async function drawMarkedCopy(
  image: Buffer,
  shapes: TImageEdit['shapes'],
  width: number,
  height: number,
): Promise<Buffer> {
  const raw = { width, height, channels: 1 as const };
  const alpha = await sharp(await drawArea(shapes, width, height), { raw })
    .linear(0.5, 0)
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  const tint = await sharp({ create: { width, height, channels: 3, background: '#ff0000' } })
    .joinChannel(alpha, { raw })
    .png()
    .toBuffer();
  return sharp(image)
    .composite([{ input: tint }])
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** The upright source with what `call` needs beside it: a mask of its size, or a marked copy. */
export async function prepareAreaInputs(source: Buffer, call: AreaCall): Promise<AreaInputs> {
  const read = await readAreaImage(source);
  if (!read.ok) {
    throw new ToolInputError(`The image cannot be edited by area (${read.code}).`);
  }
  const { buffer, width, height, format } = read.image;
  const { shapes } = call.edit;
  if (call.mode === 'marked') {
    return {
      images: [
        { buffer, type: `image/${format}`, filename: `image.${format}` },
        {
          buffer: await drawMarkedCopy(buffer, shapes, width, height),
          type: 'image/jpeg',
          filename: 'marked.jpg',
        },
      ],
      note: MARKED_AREA_NOTE,
    };
  }
  /** A mask must match its image's format, and a mask with alpha is a PNG. */
  const png = format === 'png' ? buffer : await sharp(buffer).png().toBuffer();
  if (png.length > MAX_AREA_SOURCE_BYTES) {
    throw new ToolInputError('The image is too large to edit by area.');
  }
  return {
    images: [{ buffer: png, type: 'image/png', filename: 'image.png' }],
    mask: {
      buffer: await drawMask(shapes, width, height),
      type: 'image/png',
      filename: 'mask.png',
    },
  };
}
