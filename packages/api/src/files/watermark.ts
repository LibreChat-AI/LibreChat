import sharp from 'sharp';
import {
  Constants,
  hasVisibleWatermarkText,
  DEFAULT_IMAGE_WATERMARK_TEXT,
  MAX_IMAGE_WATERMARK_TEXT_LENGTH,
  DEFAULT_IMAGE_WATERMARK_POSITION,
} from 'librechat-data-provider';
import type { ImageWatermarkPosition, TImageWatermarkConfig } from 'librechat-data-provider';
import {
  IMAGE_GEN_OAI_TOOL,
  IMAGE_EDIT_OAI_TOOL,
  GEMINI_IMAGE_GEN_TOOL,
} from '~/tools/toolkits/mapping';
import { resolveImageMimeType } from './mime';
import { mcpToolPattern } from '~/mcp/utils';

export const FLUX_TOOL = 'flux';
export const STABLE_DIFFUSION_TOOL = 'stable-diffusion';

/** Built-in image generation and editing tool names whose outputs are eligible for watermarking. */
export const BUILTIN_IMAGE_GENERATION_TOOLS: ReadonlySet<string> = new Set([
  IMAGE_GEN_OAI_TOOL,
  IMAGE_EDIT_OAI_TOOL,
  GEMINI_IMAGE_GEN_TOOL,
  FLUX_TOOL,
  STABLE_DIFFUSION_TOOL,
]);

const RESERVED_MCP_PREFIXES: readonly string[] = [
  `${Constants.mcp_all}${Constants.mcp_delimiter}`,
  `${Constants.mcp_server}${Constants.mcp_delimiter}`,
  `oauth${Constants.mcp_delimiter}`,
];

/** Formats for which sharp supports preserving plain EXIF metadata on output. */
const EXIF_SUPPORTED_OUTPUT_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

const MIN_TEXT_CANVAS_WIDTH = 32;
const MIN_TEXT_CANVAS_HEIGHT = 20;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 40;
const PILL_HEIGHT_RATIO = 1.85;
const PILL_HORIZONTAL_PADDING_EM = 1.6;

export type WatermarkOverlay = {
  svg: string;
  width: number;
  height: number;
  left: number;
  top: number;
  text: string | null;
};

/** An image too small for legible text gets a badge without any. */
export type WatermarkLabel = 'text' | 'badge';

export type WatermarkedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width: number;
  height: number;
  type: string | undefined;
  label: WatermarkLabel;
};

/** Whether sharp can retain plain EXIF metadata when encoding `format`. */
export function supportsExifOutputFormat(format?: string | null): boolean {
  return Boolean(format && EXIF_SUPPORTED_OUTPUT_FORMATS.has(format.toLowerCase()));
}

/** Whether `toolName` identifies a real MCP tool invocation rather than a reserved internal token. */
export function isMcpImageToolName(toolName: string): boolean {
  if (!mcpToolPattern.test(toolName)) {
    return false;
  }
  return !RESERVED_MCP_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * Whether an image saved for `toolName` should receive a visible watermark pill.
 * Built-in image tools are watermarked whenever `watermark.enabled` is true;
 * MCP tool image outputs are watermarked only when `watermark.includeMcp` is also true.
 */
export function shouldWatermarkImageTool(
  toolName?: string,
  watermark?: TImageWatermarkConfig,
): boolean {
  if (watermark?.enabled !== true || !toolName) {
    return false;
  }
  if (BUILTIN_IMAGE_GENERATION_TOOLS.has(toolName)) {
    return true;
  }
  if (watermark.includeMcp === true && isMcpImageToolName(toolName)) {
    return true;
  }
  return false;
}

/**
 * Strips XML 1.0 forbidden characters and unpaired UTF-16 surrogates, collapses line breaks,
 * clamps to `MAX_IMAGE_WATERMARK_TEXT_LENGTH` UTF-16 code units without splitting surrogate pairs,
 * and falls back to `DEFAULT_IMAGE_WATERMARK_TEXT` if no visible character remains.
 */
export function sanitizeWatermarkText(text?: string): string {
  if (typeof text !== 'string') {
    return DEFAULT_IMAGE_WATERMARK_TEXT;
  }
  let cleaned = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0009 || code === 0x000a || code === 0x000d) {
      cleaned += ' ';
      continue;
    }
    if (code <= 0x001f || code === 0x007f || code === 0xfffe || code === 0xffff) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += text.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    cleaned += text[i];
  }

  let trimmed = cleaned.trim();
  if (trimmed.length > MAX_IMAGE_WATERMARK_TEXT_LENGTH) {
    let cutoff = MAX_IMAGE_WATERMARK_TEXT_LENGTH;
    const lastCode = trimmed.charCodeAt(cutoff - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cutoff -= 1;
    }
    trimmed = trimmed.slice(0, cutoff).trim();
  }

  if (!trimmed || !hasVisibleWatermarkText(trimmed)) {
    return DEFAULT_IMAGE_WATERMARK_TEXT;
  }
  return trimmed;
}

/** Escapes text for safe inclusion in an SVG `<text>` element. */
export function escapeSvgText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function estimateTextEmWidth(text: string): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0x2e7f) {
      total += 1.05;
    } else if ('MW@%'.includes(ch)) {
      total += 0.98;
    } else if (
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x30 && cp <= 0x39) ||
      (cp >= 0x0600 && cp <= 0x06ff)
    ) {
      total += 0.76;
    } else if ('ilI1.,-:; '.includes(ch)) {
      total += 0.44;
    } else {
      total += 0.64;
    }
  }
  return Math.max(1, total);
}

function truncateTextToFit(text: string, fontSize: number, maxPillWidth: number): string | null {
  const ellipsis = '...';
  if (fontSize * (estimateTextEmWidth(ellipsis) + PILL_HORIZONTAL_PADDING_EM) > maxPillWidth) {
    return null;
  }
  const chars = Array.from(text);
  for (let len = chars.length - 1; len >= 1; len--) {
    const candidate = `${chars.slice(0, len).join('').trimEnd()}${ellipsis}`;
    if (fontSize * (estimateTextEmWidth(candidate) + PILL_HORIZONTAL_PADDING_EM) <= maxPillWidth) {
      return candidate;
    }
  }
  return ellipsis;
}

function resolveCornerCoords(
  canvasWidth: number,
  canvasHeight: number,
  pillWidth: number,
  pillHeight: number,
  margin: number,
  position: ImageWatermarkPosition,
): { left: number; top: number } {
  const rawLeft = position.endsWith('left') ? margin : canvasWidth - pillWidth - margin;
  const rawTop = position.startsWith('top') ? margin : canvasHeight - pillHeight - margin;
  return {
    left: Math.max(0, Math.min(canvasWidth - pillWidth, rawLeft)),
    top: Math.max(0, Math.min(canvasHeight - pillHeight, rawTop)),
  };
}

/**
 * Builds an SVG pill overlay sized and clamped strictly within `width x height`.
 * On images too small to render legible 8px text, falls back to a dark translucent corner badge
 * without text so `sharp.composite()` always succeeds.
 */
export function buildWatermarkOverlay(options: {
  width: number;
  height: number;
  text?: string;
  position?: ImageWatermarkPosition;
}): WatermarkOverlay {
  const { width, height } = options;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('Cannot build watermark overlay for invalid image dimensions');
  }

  const position: ImageWatermarkPosition =
    options.position === 'top-left' ||
    options.position === 'top-right' ||
    options.position === 'bottom-left' ||
    options.position === 'bottom-right'
      ? options.position
      : DEFAULT_IMAGE_WATERMARK_POSITION;

  const margin =
    width < 12 || height < 12
      ? 0
      : Math.max(2, Math.min(32, Math.round(Math.min(width, height) * 0.025)));
  const maxPillWidth = Math.max(1, width - 2 * margin);
  const maxPillHeight = Math.max(1, height - 2 * margin);

  const baseFontSize = Math.max(10, Math.min(MAX_FONT_SIZE, Math.round(width * 0.024)));
  const maxFontForHeight = Math.floor(maxPillHeight / PILL_HEIGHT_RATIO);
  let fontSize = Math.min(baseFontSize, maxFontForHeight);
  let label: string | null = null;

  if (
    width >= MIN_TEXT_CANVAS_WIDTH &&
    height >= MIN_TEXT_CANVAS_HEIGHT &&
    fontSize >= MIN_FONT_SIZE
  ) {
    const sanitized = sanitizeWatermarkText(options.text);
    const neededEm = estimateTextEmWidth(sanitized) + PILL_HORIZONTAL_PADDING_EM;
    if (fontSize * neededEm > maxPillWidth) {
      fontSize = Math.max(MIN_FONT_SIZE, Math.floor(maxPillWidth / neededEm));
    }
    if (fontSize * neededEm <= maxPillWidth) {
      label = sanitized;
    } else {
      label = truncateTextToFit(sanitized, MIN_FONT_SIZE, maxPillWidth);
      fontSize = MIN_FONT_SIZE;
    }
  }

  if (!label) {
    const pillWidth = Math.min(maxPillWidth, Math.max(1, Math.min(24, Math.floor(width / 3))));
    const pillHeight = Math.min(maxPillHeight, Math.max(1, Math.min(12, Math.floor(height / 3))));
    const rx = Math.floor(Math.min(pillWidth, pillHeight) / 2);
    const { left, top } = resolveCornerCoords(
      width,
      height,
      pillWidth,
      pillHeight,
      margin,
      position,
    );
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${pillWidth}" height="${pillHeight}">` +
      `<rect x="0" y="0" width="${pillWidth}" height="${pillHeight}" rx="${rx}" fill="#000000" fill-opacity="0.62"/>` +
      `</svg>`;
    return { svg, width: pillWidth, height: pillHeight, left, top, text: null };
  }

  const pillWidth = Math.min(
    maxPillWidth,
    Math.ceil(fontSize * (estimateTextEmWidth(label) + PILL_HORIZONTAL_PADDING_EM)),
  );
  const pillHeight = Math.min(maxPillHeight, Math.ceil(fontSize * PILL_HEIGHT_RATIO));
  const rx = Math.floor(pillHeight / 2);
  const { left, top } = resolveCornerCoords(width, height, pillWidth, pillHeight, margin, position);
  const textX = Math.round(pillWidth / 2);
  const textY = Math.round(pillHeight / 2 + fontSize * 0.35);
  const escaped = escapeSvgText(label);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pillWidth}" height="${pillHeight}">` +
    `<defs><clipPath id="p"><rect x="0" y="0" width="${pillWidth}" height="${pillHeight}" rx="${rx}"/></clipPath></defs>` +
    `<g clip-path="url(#p)">` +
    `<rect x="0.5" y="0.5" width="${Math.max(1, pillWidth - 1)}" height="${Math.max(1, pillHeight - 1)}" rx="${rx}" ` +
    `fill="#000000" fill-opacity="0.62" stroke="#ffffff" stroke-opacity="0.24" stroke-width="1"/>` +
    `<text x="${textX}" y="${textY}" text-anchor="middle" ` +
    `font-family="DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif" ` +
    `font-size="${fontSize}" font-weight="600" fill="#ffffff" fill-opacity="0.96">${escaped}</text>` +
    `</g></svg>`;

  return { svg, width: pillWidth, height: pillHeight, left, top, text: label };
}

/**
 * Composites a visible text watermark pill onto `inputBuffer`.
 * Normalizes EXIF orientation before placing the pill so rotated images keep an upright corner label,
 * and preserves plain EXIF metadata when sharp supports EXIF output for the image format.
 * Re-encoding drops signed provenance metadata such as C2PA Content Credentials.
 */
export async function applyImageWatermark(
  inputBuffer: Buffer,
  watermark?: TImageWatermarkConfig,
): Promise<WatermarkedImageBuffer> {
  const metadata = await sharp(inputBuffer).metadata();
  const width = metadata.autoOrient?.width ?? metadata.width;
  const height = metadata.autoOrient?.height ?? metadata.height;
  if (!width || !height) {
    throw new Error('Cannot apply watermark to image without valid dimensions');
  }

  const overlay = buildWatermarkOverlay({
    width,
    height,
    text: watermark?.text,
    position: watermark?.position,
  });

  let pipeline = sharp(inputBuffer)
    .rotate()
    .composite([{ input: Buffer.from(overlay.svg), left: overlay.left, top: overlay.top }]);

  if (supportsExifOutputFormat(metadata.format)) {
    pipeline = pipeline.keepExif();
  }

  const outputBuffer = await pipeline.toBuffer();
  const outputMetadata = await sharp(outputBuffer).metadata();

  return {
    buffer: outputBuffer,
    bytes: outputBuffer.length,
    width: outputMetadata.width ?? width,
    height: outputMetadata.height ?? height,
    type: resolveImageMimeType(outputMetadata),
    label: overlay.text === null ? 'badge' : 'text',
  };
}
