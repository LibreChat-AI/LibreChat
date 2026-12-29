import sharp from 'sharp';
import { ImageEditErrorCode } from 'librechat-data-provider';
import type { TImageEdit } from 'librechat-data-provider';
import type { ImageAreaConfig } from './capability';
import { MAX_AREA_SOURCE_BYTES, getImageArea, getImageAreaTools } from './turn';
import { ToolInputError, formatToolError } from '~/tools/format';
import { imageAreaTools, resolveToolArea } from './capability';
import { IMAGE_EDIT_OAI_TOOL } from '~/tools/toolkits/mapping';
import { drawArea, drawMask, readAreaImage } from './render';
import { areaStorageError, readImageStream } from './stream';
import { attachEditSource } from './artifact';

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

/** Counts wrong image tool calls within one area-editing turn so a repeat stops cleanly. */
const wrongAreaCalls = new WeakMap<object, number>();

/**
 * The area a call of `toolName` on `ids` must apply. A turn without an area is untouched.
 * Within a turn that selects an area, only an area-capable edit tool naming the source image
 * may run; a first wrong call tells the model what to call, and a second stops the attempt.
 */
export function planAreaEdit(
  req: AreaRequest | undefined,
  toolName: string,
  ids?: string[],
): AreaCall | undefined {
  const area = getImageArea(req);
  if (!area) {
    return undefined;
  }
  if (!area.ok) {
    throw new ToolInputError(
      `The selected image area cannot be applied (${area.code}). Do not edit the image; tell the user.`,
    );
  }
  const { file_id } = area.edit;
  const mode = resolveToolArea(toolName, req?.config);
  if (mode !== 'none' && Array.isArray(ids) && ids.includes(file_id)) {
    return { edit: area.edit, mode, ids: [file_id, ...ids.filter((id) => id !== file_id)] };
  }
  const count = (wrongAreaCalls.get(req!) ?? 0) + 1;
  wrongAreaCalls.set(req!, count);
  if (count >= 2) {
    throw new ToolInputError(
      'The selected image area could not be edited. Do not call any image tool again; tell the user.',
    );
  }
  const allowed = getImageAreaTools(req)?.length ? getImageAreaTools(req)! : [IMAGE_EDIT_OAI_TOOL];
  const target = allowed.map((name) => `\`${name}\``).join(' or ');
  if (mode === 'none') {
    throw new ToolInputError(
      `The user selected an area of image ${file_id}, which \`${toolName}\` cannot edit. Call ${target} with "${file_id}" in image_ids instead.`,
    );
  }
  throw new ToolInputError(
    `The user selected an area of image ${file_id}, which this call leaves out. Call \`${toolName}\` again with "${file_id}" in image_ids.`,
  );
}

/** Whether a tool call may run in this turn, with its area plan or plain refusal text. */
export type AreaGate = { ok: true; plan?: AreaCall } | { ok: false; message: string };

/**
 * Checks whether `toolName` may run in this turn. Runs `planAreaEdit` and turns any refusal
 * (including tools without area-edit capability such as Gemini) into approved plain error text
 * for `service`.
 */
export function guardAreaEdit(
  req: AreaRequest | undefined,
  toolName: string,
  service: string,
  ids?: string[],
): AreaGate {
  try {
    return { ok: true, plan: planAreaEdit(req, toolName, ids) };
  } catch (error) {
    return { ok: false, message: formatToolError(error, service) };
  }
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
    .raw()
    .toBuffer();
  return sharp(image)
    .composite([{ input: tint, raw: { width, height, channels: 4 } }])
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** A file whose header reads but whose pixels do not is as unsupported as any other. */
function unreadable(): never {
  throw new ToolInputError(
    `The image cannot be edited by area (${ImageEditErrorCode.unsupportedImage}).`,
  );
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
          buffer: await drawMarkedCopy(buffer, shapes, width, height).catch(unreadable),
          type: 'image/jpeg',
          filename: 'marked.jpg',
        },
      ],
      note: MARKED_AREA_NOTE,
    };
  }
  /** A mask must match its image's format and colour form (non-palette sRGB RGBA PNG). */
  const png =
    read.image.normalize === false
      ? buffer
      : await sharp(buffer)
          .toColourspace('srgb')
          .ensureAlpha()
          // Preserve PNG filtering efficiency when adding an opaque channel.
          .png({ palette: false, adaptiveFiltering: format === 'png' })
          .toBuffer()
          .catch(unreadable);
  if (png.length > MAX_AREA_SOURCE_BYTES) {
    throw new ToolInputError(
      `The image is too large to edit by area (${ImageEditErrorCode.imageTooLarge}).`,
    );
  }
  return {
    images: [{ buffer: png, type: 'image/png', filename: 'image.png' }],
    mask: {
      buffer: await drawMask(shapes, width, height).catch(unreadable),
      type: 'image/png',
      filename: 'mask.png',
    },
  };
}

/** A multipart request, as far as an area edit fills one. */
interface AreaForm {
  append(name: string, value: Buffer, options: { filename: string; contentType: string }): void;
}

/** Records on a tool's artifact what its images were edited from. */
export type AttachArea = <T extends object>(
  artifact: T,
  context: Parameters<typeof attachEditSource>[2],
) => T;

function attachArea({ edit }: AreaCall, image: Buffer): AttachArea {
  return (artifact, context) =>
    attachEditSource(artifact, { file_id: edit.file_id, image }, context);
}

/**
 * Appends the source of an area edit to an image edit request, with its mask or marked copy.
 * Returns what to add to the prompt and how to record the source on the result.
 */
export async function appendAreaParts(
  form: AreaForm,
  open: () => Promise<AsyncIterable<Buffer | string>>,
  call: AreaCall,
  storage: string,
): Promise<{ note: string; attach: AttachArea }> {
  let source: Buffer;
  try {
    source = await readImageStream(await open(), MAX_AREA_SOURCE_BYTES);
  } catch (error) {
    if (error instanceof ToolInputError) {
      throw error;
    }
    throw new ToolInputError(
      `The image cannot be edited by area (${areaStorageError(error, storage)}).`,
    );
  }
  const { images, mask, note } = await prepareAreaInputs(source, call);
  for (const { buffer, filename, type } of images) {
    form.append('image[]', buffer, { filename, contentType: type });
  }
  if (mask) {
    form.append('mask', mask.buffer, { filename: mask.filename, contentType: mask.type });
  }
  return { note: note ? `\n\n${note}` : '', attach: attachArea(call, source) };
}
