import sharp from 'sharp';
import {
  Constants,
  IMAGE_WATERMARK_COLOR_STYLES,
  IMAGE_WATERMARK_ICON_ASPECT,
  hasVisibleWatermarkText,
  resolveWatermarkText,
  splitWatermarkLabel,
  DEFAULT_IMAGE_WATERMARK_TEXT,
  MAX_IMAGE_WATERMARK_TEXT_LENGTH,
  DEFAULT_IMAGE_WATERMARK_POSITION,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkSize,
  ImageWatermarkPosition,
  TImageWatermarkConfig,
} from 'librechat-data-provider';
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
const WATERMARK_FONT_FAMILY = 'DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif';

const AI_MARK_PATHS = [
  'M0.465125 15.9998C0.346729 15.9998 0.239207 15.95 0.143766 15.8518C0.0471167 15.7522 0 15.6428 0 15.5209C0 15.445 0.00725149 15.3766 0.0217489 15.3157L5.23838 0.643243C5.28308 0.475324 5.3749 0.327308 5.51625 0.197948C5.65639 0.0685879 5.85331 0.00390625 6.1046 0.00390625H9.38946C9.64075 0.00390625 9.83646 0.0685879 9.97781 0.197948C10.118 0.327308 10.211 0.476568 10.2557 0.643243L15.4494 15.3157C15.4784 15.3766 15.4941 15.445 15.4941 15.5209C15.4941 15.6428 15.4457 15.7535 15.3503 15.8518C15.2536 15.9513 15.1389 15.9998 15.006 15.9998H12.2756C12.0534 15.9998 11.8866 15.9426 11.7767 15.8281C11.6655 15.7137 11.5955 15.6104 11.5653 15.5196L10.6991 13.1887H4.77205L3.92879 15.5196C3.89859 15.6104 3.83214 15.7137 3.72945 15.8281C3.62555 15.9426 3.44796 15.9998 3.19667 15.9998H0.466334H0.465125ZM5.68176 9.89746H9.8111L7.72468 3.86356L5.68297 9.89746H5.68176Z',
  'M17.8008 15.9996C17.6375 15.9996 17.5046 15.9461 17.4006 15.8391C17.2966 15.7322 17.2446 15.5953 17.2446 15.4274V0.57217C17.2446 0.404251 17.2966 0.267428 17.4006 0.160457C17.5046 0.0534865 17.6375 0 17.8008 0H20.7772C20.9404 0 21.0734 0.0534865 21.1774 0.160457C21.2814 0.267428 21.3334 0.404251 21.3334 0.57217V15.4274C21.3334 15.5953 21.2814 15.7322 21.1774 15.8391C21.0734 15.9461 20.9404 15.9996 20.7772 15.9996H17.8008Z',
];

export type ApplyImageWatermarkOptions = TImageWatermarkConfig & {
  language?: string;
  uiLanguage?: string;
};

export function requestUiLanguage(req?: {
  cookies?: { lang?: unknown };
  headers?: { 'accept-language'?: unknown };
}): string | undefined {
  const cookie = req?.cookies?.lang;
  if (typeof cookie === 'string' && cookie.trim()) {
    return cookie;
  }
  const header = req?.headers?.['accept-language'];
  if (typeof header === 'string' && header.trim()) {
    return header.split(',')[0];
  }
  return undefined;
}

export type WatermarkOverlay = {
  svg: string;
  width: number;
  height: number;
  left: number;
  top: number;
  text: string | null;
};

export type WatermarkedImageBuffer = {
  buffer: Buffer;
  bytes: number;
  width: number;
  height: number;
  type: string | undefined;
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

function estimateTextEmWidth(text: string, wide = false): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0x2e7f) {
      total += 1.05;
    } else if (wide && 'mw'.includes(ch)) {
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

async function measureRenderedTextWidth(text: string, fontSize: number): Promise<number> {
  if (!text) {
    return 0;
  }
  const pad = 2;
  const canvasWidth = Math.ceil(fontSize * (text.length + 2) * 1.25) + pad * 2;
  const canvasHeight = Math.ceil(fontSize * 2.5);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasWidth}" height="${canvasHeight}">` +
    `<text x="${pad}" y="${fontSize + pad}" font-family="${WATERMARK_FONT_FAMILY}" ` +
    `font-size="${fontSize}" font-weight="600" fill="#000000">${escapeSvgText(text)}</text>` +
    `</svg>`;
  const { data, info } = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let maxX = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * 4;
      if (data[i + 3] > 20 && data[i] < 128) {
        maxX = Math.max(maxX, x);
      }
    }
  }
  if (maxX < 0) {
    return fontSize * estimateTextEmWidth(text, true);
  }
  return maxX - pad + 1;
}

async function truncateTextToFit(
  text: string,
  fontSize: number,
  maxPillWidth: number,
  measure = false,
): Promise<string | null> {
  const ellipsis = '...';
  const widthOf = async (value: string) =>
    measure
      ? measureRenderedTextWidth(value, fontSize)
      : Promise.resolve(fontSize * estimateTextEmWidth(value));
  if ((await widthOf(ellipsis)) + fontSize * PILL_HORIZONTAL_PADDING_EM > maxPillWidth) {
    return null;
  }
  const chars = Array.from(text);
  for (let len = chars.length - 1; len >= 1; len--) {
    const candidate = `${chars.slice(0, len).join('').trimEnd()}${ellipsis}`;
    if ((await widthOf(candidate)) + fontSize * PILL_HORIZONTAL_PADDING_EM <= maxPillWidth) {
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

function parseCssColor(color: string): { fill: string; opacity: number } {
  const rgba = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
  if (!rgba) {
    return { fill: color, opacity: 1 };
  }
  const [, r, g, b, a] = rgba;
  return {
    fill: `rgb(${r}, ${g}, ${b})`,
    opacity: a == null ? 1 : Number(a),
  };
}

function aiMarkSvg(x: number, y: number, width: number, height: number, fill: string): string {
  const sx = width / 22;
  const sy = height / 16;
  return (
    `<g transform="translate(${x} ${y}) scale(${sx} ${sy})" fill="${fill}">` +
    AI_MARK_PATHS.map((d) => `<path d="${d}"/>`).join('') +
    `</g>`
  );
}

function resolveWatermarkPaint(color?: ImageWatermarkColor): {
  fill: string;
  opacity: number;
  foreground: string;
  textOpacity: number;
} {
  if (!color) {
    return { fill: '#000000', opacity: 0.62, foreground: '#ffffff', textOpacity: 0.96 };
  }
  const { background, foreground } = IMAGE_WATERMARK_COLOR_STYLES[color];
  const parsed = parseCssColor(background);
  return { fill: parsed.fill, opacity: parsed.opacity, foreground, textOpacity: 1 };
}

function iconWidthFor(fontSize: number, hasIcon: boolean): number {
  return hasIcon ? Math.round(fontSize * IMAGE_WATERMARK_ICON_ASPECT) : 0;
}

function contentWidthEm(label: string, hasIcon: boolean): number {
  const textEm = label ? estimateTextEmWidth(label) : 0;
  const iconEm = hasIcon ? IMAGE_WATERMARK_ICON_ASPECT : 0;
  const gapEm = hasIcon && label ? 0.35 : 0;
  return textEm + iconEm + gapEm;
}

function contentWidthPx(
  textWidth: number,
  fontSize: number,
  hasIcon: boolean,
  hasLabel: boolean,
): number {
  const gap = hasIcon && hasLabel ? Math.round(fontSize * 0.35) : 0;
  return textWidth + iconWidthFor(fontSize, hasIcon) + gap;
}

/**
 * Builds an SVG pill overlay sized and clamped strictly within `width x height`.
 * On images too small to render legible 8px text, falls back to a dark translucent corner badge
 * without text so `sharp.composite()` always succeeds.
 */
export async function buildWatermarkOverlay(options: {
  width: number;
  height: number;
  text?: string;
  position?: ImageWatermarkPosition | string;
  color?: ImageWatermarkColor;
  size?: ImageWatermarkSize;
}): Promise<WatermarkOverlay> {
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
  const paint = resolveWatermarkPaint(options.color);

  const margin =
    width < 12 || height < 12
      ? 0
      : Math.max(2, Math.min(32, Math.round(Math.min(width, height) * 0.025)));
  const maxPillWidth = Math.max(1, width - 2 * margin);
  const maxPillHeight = Math.max(1, height - 2 * margin);

  if (options.size === 'small') {
    const fontSize = Math.max(
      6,
      Math.min(MAX_FONT_SIZE, Math.round(Math.min(width, height) * 0.024)),
    );
    const badgePadX = Math.max(2, Math.round(fontSize * 0.8));
    const desiredIconHeight = fontSize;
    const desiredIconWidth = Math.round(desiredIconHeight * IMAGE_WATERMARK_ICON_ASPECT);
    const diameter = Math.min(
      maxPillWidth,
      maxPillHeight,
      Math.max(desiredIconWidth, desiredIconHeight) + badgePadX * 2,
    );
    const inset = diameter >= 6 ? 1 : 0;
    const maxIconWidth = Math.max(1, diameter - inset * 2);
    const maxIconHeight = Math.max(1, diameter - inset * 2);
    let iconHeight = Math.min(desiredIconHeight, maxIconHeight);
    let iconWidth = Math.round(iconHeight * IMAGE_WATERMARK_ICON_ASPECT);
    if (iconWidth > maxIconWidth) {
      iconWidth = maxIconWidth;
      iconHeight = Math.max(1, Math.round(iconWidth / IMAGE_WATERMARK_ICON_ASPECT));
    }
    const { left, top } = resolveCornerCoords(width, height, diameter, diameter, margin, position);
    const radius = Math.max(0.5, diameter / 2 - 0.5);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${diameter}" height="${diameter}">` +
      `<circle cx="${diameter / 2}" cy="${diameter / 2}" r="${radius}" fill="${paint.fill}" fill-opacity="${paint.opacity}"/>` +
      aiMarkSvg(
        (diameter - iconWidth) / 2,
        (diameter - iconHeight) / 2,
        iconWidth,
        iconHeight,
        paint.foreground,
      ) +
      `</svg>`;
    return { svg, width: diameter, height: diameter, left, top, text: null };
  }

  const baseFontSize = Math.max(10, Math.min(MAX_FONT_SIZE, Math.round(width * 0.024)));
  const maxFontForHeight = Math.floor(maxPillHeight / PILL_HEIGHT_RATIO);
  let fontSize = Math.min(baseFontSize, maxFontForHeight);
  let label: string | null = null;
  let hasIcon = false;
  let iconAtEnd = false;

  if (
    width >= MIN_TEXT_CANVAS_WIDTH &&
    height >= MIN_TEXT_CANVAS_HEIGHT &&
    fontSize >= MIN_FONT_SIZE
  ) {
    const sanitized = sanitizeWatermarkText(options.text);
    const parts = splitWatermarkLabel(sanitized);
    hasIcon = parts.hasIcon;
    iconAtEnd = parts.iconAtEnd;
    const candidate = parts.hasIcon ? parts.text : sanitized;
    /** eduGenAI: fit icon labels to measured text width */
    const neededPx = async (size: number) => {
      if (!hasIcon) {
        return size * (contentWidthEm(candidate, hasIcon) + PILL_HORIZONTAL_PADDING_EM);
      }
      const textWidth = candidate ? await measureRenderedTextWidth(candidate, size) : 0;
      return (
        contentWidthPx(textWidth, size, hasIcon, Boolean(candidate)) +
        size * PILL_HORIZONTAL_PADDING_EM
      );
    };
    let needed = await neededPx(fontSize);
    if (needed > maxPillWidth) {
      fontSize = Math.max(MIN_FONT_SIZE, Math.floor((fontSize * maxPillWidth) / needed));
      needed = await neededPx(fontSize);
    }
    if (needed <= maxPillWidth || (hasIcon && !candidate)) {
      label = candidate;
    } else {
      const reservedPx = hasIcon
        ? Math.round(MIN_FONT_SIZE * IMAGE_WATERMARK_ICON_ASPECT) + Math.round(MIN_FONT_SIZE * 0.35)
        : 0;
      label = await truncateTextToFit(candidate, MIN_FONT_SIZE, maxPillWidth - reservedPx, hasIcon);
      fontSize = MIN_FONT_SIZE;
    }
  }

  if (label == null && !hasIcon) {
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
      `<rect x="0" y="0" width="${pillWidth}" height="${pillHeight}" rx="${rx}" fill="${paint.fill}" fill-opacity="${paint.opacity}"/>` +
      `</svg>`;
    return { svg, width: pillWidth, height: pillHeight, left, top, text: null };
  }

  const displayLabel = label ?? '';
  let textWidth = 0;
  if (displayLabel && hasIcon) {
    textWidth = await measureRenderedTextWidth(displayLabel, fontSize);
  } else if (displayLabel) {
    textWidth = fontSize * estimateTextEmWidth(displayLabel);
  }
  const pillWidth = Math.min(
    maxPillWidth,
    Math.ceil(
      hasIcon
        ? contentWidthPx(textWidth, fontSize, hasIcon, Boolean(displayLabel)) +
            fontSize * PILL_HORIZONTAL_PADDING_EM
        : fontSize * (contentWidthEm(displayLabel, hasIcon) + PILL_HORIZONTAL_PADDING_EM),
    ),
  );
  const pillHeight = Math.min(maxPillHeight, Math.ceil(fontSize * PILL_HEIGHT_RATIO));
  const rx = Math.floor(pillHeight / 2);
  const { left, top } = resolveCornerCoords(width, height, pillWidth, pillHeight, margin, position);
  const textY = Math.round(pillHeight / 2 + fontSize * 0.35);
  const iconWidth = iconWidthFor(fontSize, hasIcon);
  const iconHeight = hasIcon ? fontSize : 0;
  const gap = hasIcon && displayLabel ? Math.round(fontSize * 0.35) : 0;
  const padX = Math.max(4, Math.round((fontSize * PILL_HORIZONTAL_PADDING_EM) / 2));
  const iconY = (pillHeight - iconHeight) / 2;
  let iconX = padX;
  let textX = Math.round(pillWidth / 2);
  let textAnchor: 'middle' | 'start' = 'middle';
  let textClipX = 0;
  let textClipWidth = pillWidth;
  if (hasIcon && iconAtEnd) {
    iconX = Math.max(0, pillWidth - padX - iconWidth);
    textX = padX;
    textAnchor = 'start';
    textClipX = padX;
    textClipWidth = Math.max(1, iconX - gap - textClipX);
  } else if (hasIcon) {
    iconX = padX;
    textX = padX + iconWidth + gap;
    textAnchor = 'start';
    textClipX = textX;
    textClipWidth = Math.max(1, pillWidth - padX - textClipX);
  }

  let content = '';
  if (hasIcon) {
    content += aiMarkSvg(iconX, iconY, iconWidth, iconHeight, paint.foreground);
  }
  if (displayLabel) {
    const textNode =
      `<text x="${textX}" y="${textY}" text-anchor="${textAnchor}" ` +
      `font-family="${WATERMARK_FONT_FAMILY}" ` +
      `font-size="${fontSize}" font-weight="600" fill="${paint.foreground}" fill-opacity="${paint.textOpacity}">${escapeSvgText(displayLabel)}</text>`;
    content += hasIcon ? `<g clip-path="url(#label)">${textNode}</g>` : textNode;
  }

  const labelClip = hasIcon
    ? `<clipPath id="label"><rect x="${textClipX}" y="0" width="${textClipWidth}" height="${pillHeight}"/></clipPath>`
    : '';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pillWidth}" height="${pillHeight}">` +
    `<defs><clipPath id="p"><rect x="0" y="0" width="${pillWidth}" height="${pillHeight}" rx="${rx}"/></clipPath>${labelClip}</defs>` +
    `<g clip-path="url(#p)">` +
    `<rect x="0.5" y="0.5" width="${Math.max(1, pillWidth - 1)}" height="${Math.max(1, pillHeight - 1)}" rx="${rx}" ` +
    `fill="${paint.fill}" fill-opacity="${paint.opacity}" stroke="#ffffff" stroke-opacity="0.24" stroke-width="1"/>` +
    content +
    `</g></svg>`;

  return { svg, width: pillWidth, height: pillHeight, left, top, text: displayLabel || null };
}

function resolveBurnLanguage(configured?: string, uiLanguage?: string): string {
  if (configured && configured !== 'auto') {
    return configured;
  }
  const code = uiLanguage?.trim().toLowerCase().split(/[-_]/)[0];
  return code && /^[a-z]{2}$/.test(code) ? code : 'en';
}

function resolveApplyOptions(watermark?: ApplyImageWatermarkOptions): {
  text: string;
  position: ImageWatermarkPosition;
  color?: ImageWatermarkColor;
  size?: ImageWatermarkSize;
} {
  const language = resolveBurnLanguage(watermark?.language, watermark?.uiLanguage);
  const position =
    watermark?.position === 'top-left' ||
    watermark?.position === 'top-right' ||
    watermark?.position === 'bottom-left' ||
    watermark?.position === 'bottom-right'
      ? watermark.position
      : DEFAULT_IMAGE_WATERMARK_POSITION;
  return {
    text: sanitizeWatermarkText(resolveWatermarkText(watermark?.text, language)),
    position,
    color: watermark?.color,
    size: watermark?.size,
  };
}

/**
 * Composites a visible text watermark pill onto `inputBuffer`.
 * Normalizes EXIF orientation before placing the pill so rotated images keep an upright corner label,
 * and preserves plain EXIF metadata when sharp supports EXIF output for the image format.
 * Re-encoding drops signed provenance metadata such as C2PA Content Credentials.
 */
export async function applyImageWatermark(
  inputBuffer: Buffer,
  watermark?: ApplyImageWatermarkOptions,
): Promise<WatermarkedImageBuffer> {
  const metadata = await sharp(inputBuffer).metadata();
  const width = metadata.autoOrient?.width ?? metadata.width;
  const height = metadata.autoOrient?.height ?? metadata.height;
  if (!width || !height) {
    throw new Error('Cannot apply watermark to image without valid dimensions');
  }

  const resolved = resolveApplyOptions(watermark);
  const overlay = await buildWatermarkOverlay({
    width,
    height,
    text: resolved.text,
    position: resolved.position,
    color: resolved.color,
    size: resolved.size,
  });

  let pipeline = sharp(inputBuffer)
    .rotate()
    .composite([
      {
        input: Buffer.from(overlay.svg),
        left: Math.round(overlay.left),
        top: Math.round(overlay.top),
      },
    ]);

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
  };
}
