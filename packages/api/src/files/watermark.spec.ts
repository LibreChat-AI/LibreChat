import sharp from 'sharp';
import {
  FLUX_TOOL,
  escapeSvgText,
  applyImageWatermark,
  requestUiLanguage,
  STABLE_DIFFUSION_TOOL,
  buildWatermarkOverlay,
  sanitizeWatermarkText,
  shouldWatermarkImageTool,
} from './watermark';

async function solidImage(
  width: number,
  height: number,
  options: { format?: 'png' | 'jpeg' | 'webp' | 'gif'; channels?: 3 | 4; gray?: boolean } = {},
): Promise<Buffer> {
  const { format = 'png', channels = 3, gray = false } = options;
  const background =
    channels === 4 ? { r: 235, g: 240, b: 245, alpha: 1 } : { r: 235, g: 240, b: 245 };
  let pipeline = sharp({ create: { width, height, channels, background } });
  if (gray) {
    pipeline = pipeline.greyscale();
  }
  return pipeline.toFormat(format).toBuffer();
}

async function cornerMean(
  buffer: Buffer,
  corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right',
): Promise<number> {
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const patchW = Math.min(180, Math.floor(width / 3));
  const patchH = Math.min(70, Math.floor(height / 4));
  const left = corner.endsWith('left') ? 0 : width - patchW;
  const top = corner.startsWith('top') ? 0 : height - patchH;
  const crop = await sharp(buffer).extract({ left, top, width: patchW, height: patchH }).toBuffer();
  const stats = await sharp(crop).stats();
  return stats.channels[0].mean;
}

async function lightInkBounds(svg: string): Promise<{ minX: number; maxX: number; width: number }> {
  const { data, info } = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let minX = info.width;
  let maxX = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * 4;
      if (data[i] > 200 && data[i + 3] > 40) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
      }
    }
  }
  return { minX, maxX, width: maxX < 0 ? 0 : maxX - minX + 1 };
}

function svgWithoutIcon(svg: string): string {
  return svg.replace(/<g transform="translate[^"]*" fill="[^"]+">[\s\S]*?<\/g>/, '');
}

function svgWithoutText(svg: string): string {
  return svg
    .replace(/<clipPath id="label">[\s\S]*?<\/clipPath>/, '')
    .replace(/<g clip-path="url\(#label\)">[\s\S]*?<\/g>/g, '')
    .replace(/<text[\s\S]*?<\/text>/g, '');
}

function svgWithoutLabelClip(svg: string): string {
  return svg
    .replace(/<clipPath id="label">[\s\S]*?<\/clipPath>/, '')
    .replace(/<g clip-path="url\(#label\)">([\s\S]*?)<\/g>/g, '$1');
}

describe('shouldWatermarkImageTool', () => {
  it('stays off by default or when enabled is false', () => {
    expect(shouldWatermarkImageTool('image_gen_oai', undefined)).toBe(false);
    expect(shouldWatermarkImageTool('image_gen_oai', {})).toBe(false);
    expect(shouldWatermarkImageTool('image_gen_oai', { enabled: false })).toBe(false);
  });

  it.each([
    'image_gen_oai',
    'image_edit_oai',
    'gemini_image_gen',
    FLUX_TOOL,
    STABLE_DIFFUSION_TOOL,
  ])('matches built-in image tool %s when enabled', (toolName) => {
    expect(shouldWatermarkImageTool(toolName, { enabled: true })).toBe(true);
  });

  it('skips MCP tools unless includeMcp is explicitly true', () => {
    expect(shouldWatermarkImageTool('render_mcp_studio', { enabled: true })).toBe(false);
    expect(
      shouldWatermarkImageTool('render_mcp_studio', { enabled: true, includeMcp: false }),
    ).toBe(false);
    expect(shouldWatermarkImageTool('render_mcp_studio', { enabled: true, includeMcp: true })).toBe(
      true,
    );
  });

  it('never matches omitted, non-image, or reserved internal tool names', () => {
    const config = { enabled: true, includeMcp: true };
    expect(shouldWatermarkImageTool(undefined, config)).toBe(false);
    expect(shouldWatermarkImageTool('', config)).toBe(false);
    expect(shouldWatermarkImageTool('execute_code', config)).toBe(false);
    expect(shouldWatermarkImageTool('read_file', config)).toBe(false);
    expect(shouldWatermarkImageTool('sys__all__sys_mcp_studio', config)).toBe(false);
    expect(shouldWatermarkImageTool('sys__server__sys_mcp_studio', config)).toBe(false);
    expect(shouldWatermarkImageTool('oauth_mcp_studio', config)).toBe(false);
  });
});

describe('sanitizeWatermarkText and escapeSvgText', () => {
  it('falls back to AI-generated for missing, empty, or invisible-only input', () => {
    expect(sanitizeWatermarkText(undefined)).toBe('AI-generated');
    expect(sanitizeWatermarkText('   \n\t  ')).toBe('AI-generated');
    expect(sanitizeWatermarkText('\u200B\u200C')).toBe('AI-generated');
  });

  it('strips XML-invalid characters and unpaired surrogates and clamps safely to 64 code units', () => {
    expect(sanitizeWatermarkText('AI\u0000\uFFFE\uD800label\nnext')).toBe('AIlabel next');
    const longWithEmojiAtBoundary = `${'a'.repeat(63)}\uD83D\uDE00`;
    const clamped = sanitizeWatermarkText(longWithEmojiAtBoundary);
    expect(clamped).toBe('a'.repeat(63));
  });

  it('escapes XML special characters for SVG text safety', () => {
    expect(escapeSvgText(`<script>&"'`)).toBe('&lt;script&gt;&amp;&quot;&#39;');
  });
});

describe('buildWatermarkOverlay', () => {
  it.each(['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const)(
    'places and bounds the pill inside the %s corner',
    async (position) => {
      const overlay = await buildWatermarkOverlay({
        width: 768,
        height: 512,
        text: '<AI & "Co">',
        position,
      });
      expect(overlay.text).toBe('<AI & "Co">');
      expect(overlay.svg).toContain('&lt;AI &amp; &quot;Co&quot;&gt;');
      expect(overlay.svg).not.toContain('<AI');
      expect(overlay.left).toBeGreaterThanOrEqual(0);
      expect(overlay.top).toBeGreaterThanOrEqual(0);
      expect(overlay.left + overlay.width).toBeLessThanOrEqual(768);
      expect(overlay.top + overlay.height).toBeLessThanOrEqual(512);
      if (position.endsWith('left')) {
        expect(overlay.left).toBeLessThan(100);
      } else {
        expect(overlay.left).toBeGreaterThan(400);
      }
      if (position.startsWith('top')) {
        expect(overlay.top).toBeLessThan(100);
      } else {
        expect(overlay.top).toBeGreaterThan(300);
      }
    },
  );

  it.each([
    [1, 1],
    [8, 8],
    [24, 24],
    [2000, 16],
    [16, 2000],
    [64, 48],
  ])('always fits within extreme %ix%i dimensions', async (width, height) => {
    const overlay = await buildWatermarkOverlay({
      width,
      height,
      text: 'A very long watermark label that exceeds narrow image widths easily',
      position: 'bottom-right',
    });
    expect(overlay.width).toBeGreaterThanOrEqual(1);
    expect(overlay.height).toBeGreaterThanOrEqual(1);
    expect(overlay.left).toBeGreaterThanOrEqual(0);
    expect(overlay.top).toBeGreaterThanOrEqual(0);
    expect(overlay.left + overlay.width).toBeLessThanOrEqual(width);
    expect(overlay.top + overlay.height).toBeLessThanOrEqual(height);
  });

  it('applies the configured color to the pill', async () => {
    const overlay = await buildWatermarkOverlay({
      width: 768,
      height: 512,
      text: 'AI-generated',
      position: 'bottom-right',
      color: 'whiteTransparent',
    });
    expect(overlay.text).toBe('AI-generated');
    expect(overlay.svg).toContain('text-anchor="middle"');
    expect(overlay.svg).toContain('fill="rgb(255, 255, 255)"');
    expect(overlay.svg).toContain('fill-opacity="0.72"');
  });

  it('draws a round icon badge when size is small', async () => {
    const overlay = await buildWatermarkOverlay({
      width: 768,
      height: 512,
      text: '{{0}} Generated',
      position: 'bottom-right',
      size: 'small',
    });
    expect(overlay.width).toBe(overlay.height);
    expect(overlay.svg).toContain('<circle');
    expect(overlay.svg).toContain('<path');
    expect(overlay.svg).not.toContain('Generated');
    expect(overlay.text).toBeNull();
  });

  it('replaces the icon token with the AI mark', async () => {
    const overlay = await buildWatermarkOverlay({
      width: 768,
      height: 512,
      text: '{{0}} Generated',
      position: 'bottom-right',
      color: 'whiteTransparent',
      size: 'large',
    });
    expect(overlay.svg).toContain('<path');
    expect(overlay.svg).toContain('Generated');
    expect(overlay.text).toBe('Generated');
  });

  it.each([
    ['Gemaakt met {{0}}', 1024, 1024],
    ['{{0}} Gemaakt met', 1024, 1024],
    ['Gemaakt met {{0}}', 1100, 620],
    ['{{0}} Gemaakt met', 1100, 620],
    ['GEMAAKT MET {{0}}', 768, 768],
    ['Made with {{0}}', 768, 768],
    ['{{0}} GENERATED', 768, 768],
  ])('keeps the icon and the full %s label apart on a %ix%i image', async (text, width, height) => {
    const overlay = await buildWatermarkOverlay({
      width,
      height,
      text,
      position: 'bottom-right',
      color: 'black',
      size: 'large',
    });
    const fontSize = Number(overlay.svg.match(/font-size="(\d+)"/)?.[1]);
    const textInk = await lightInkBounds(svgWithoutIcon(overlay.svg));
    const iconInk = await lightInkBounds(svgWithoutText(overlay.svg));
    const fullTextInk = await lightInkBounds(svgWithoutLabelClip(svgWithoutIcon(overlay.svg)));
    expect(fontSize).toBeGreaterThan(0);
    expect(textInk.width).toBeGreaterThan(0);
    expect(iconInk.width).toBeGreaterThan(0);
    expect(fullTextInk.width).toBeGreaterThan(0);
    expect(textInk.width).toBe(fullTextInk.width);
    expect(textInk.minX).toBe(fullTextInk.minX);
    expect(textInk.maxX).toBe(fullTextInk.maxX);
    const gap = text.trim().endsWith('{{0}}')
      ? iconInk.minX - textInk.maxX
      : textInk.minX - iconInk.maxX;
    expect(gap).toBeGreaterThanOrEqual(2);
    expect(gap).toBeLessThanOrEqual(Math.round(fontSize * 0.7));
  });

  it('places the icon between Generated with and for Company', async () => {
    const overlay = await buildWatermarkOverlay({
      width: 1024,
      height: 1024,
      text: 'Generated with {{0}} for Company',
      position: 'bottom-right',
      color: 'black',
      size: 'large',
    });
    expect(overlay.svg).toContain('>Generated with</text>');
    expect(overlay.svg).toContain('>for Company</text>');
    expect(overlay.svg).not.toContain('Generated with for Company');

    const prefixInk = await lightInkBounds(
      svgWithoutIcon(overlay.svg).replace(/<text[^>]*>for Company<\/text>/, ''),
    );
    const suffixInk = await lightInkBounds(
      svgWithoutIcon(overlay.svg).replace(/<text[^>]*>Generated with<\/text>/, ''),
    );
    const iconInk = await lightInkBounds(svgWithoutText(overlay.svg));
    expect(prefixInk.maxX).toBeLessThan(iconInk.minX);
    expect(iconInk.maxX).toBeLessThan(suffixInk.minX);
  });

  it.each([
    ['Gemaakt met', 1024, 1024, 214, 47],
    ['AI-generated', 1024, 1024, 233, 47],
    ['Gemaakt met', 1100, 620, 223, 49],
    ['AI-generated', 1100, 620, 243, 49],
  ])(
    'keeps the plain %s pill on %ix%i at %ix%i',
    async (text, width, height, pillWidth, pillHeight) => {
      const overlay = await buildWatermarkOverlay({
        width,
        height,
        text,
        position: 'bottom-right',
        color: 'black',
        size: 'large',
      });
      expect(overlay.width).toBe(pillWidth);
      expect(overlay.height).toBe(pillHeight);
      expect(overlay.svg).toContain('text-anchor="middle"');
      expect(overlay.svg).not.toContain('clipPath id="label"');
    },
  );

  it.each([16, 24])('keeps the small badge icon inside a %ipx-high image', async (height) => {
    const width = 200;
    const overlay = await buildWatermarkOverlay({
      width,
      height,
      text: '{{0}} Generated',
      position: 'bottom-right',
      color: 'black',
      size: 'small',
    });
    expect(overlay.left).toBeGreaterThanOrEqual(0);
    expect(overlay.top).toBeGreaterThanOrEqual(0);
    expect(overlay.left + overlay.width).toBeLessThanOrEqual(width);
    expect(overlay.top + overlay.height).toBeLessThanOrEqual(height);

    const icon = overlay.svg.match(/translate\(([^ ]+) ([^)]+)\) scale\(([^ ]+) ([^)]+)\)/);
    expect(icon).not.toBeNull();
    const iconX = Number(icon?.[1]);
    const iconY = Number(icon?.[2]);
    const iconW = Number(icon?.[3]) * 22;
    const iconH = Number(icon?.[4]) * 16;
    expect(iconX).toBeGreaterThanOrEqual(1);
    expect(iconY).toBeGreaterThanOrEqual(1);
    expect(iconX + iconW).toBeLessThanOrEqual(overlay.width - 1);
    expect(iconY + iconH).toBeLessThanOrEqual(overlay.height - 1);

    const { data, info } = await sharp(Buffer.from(overlay.svg))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let minX = info.width;
    let maxX = 0;
    let minY = info.height;
    let maxY = 0;
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const i = (y * info.width + x) * 4;
        if (data[i] > 200 && data[i + 3] > 40) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    expect(minX).toBeGreaterThanOrEqual(1);
    expect(minY).toBeGreaterThanOrEqual(1);
    expect(maxX).toBeLessThanOrEqual(info.width - 2);
    expect(maxY).toBeLessThanOrEqual(info.height - 2);
  });
});

describe('applyImageWatermark', () => {
  it('darkens the chosen corner while leaving the opposite corner unchanged', async () => {
    const input = await solidImage(512, 512);

    const bottomRight = await applyImageWatermark(input, {
      enabled: true,
      text: 'AI-generated',
      position: 'bottom-right',
    });
    expect(await cornerMean(bottomRight.buffer, 'bottom-right')).toBeLessThan(225);
    expect(await cornerMean(bottomRight.buffer, 'top-left')).toBeGreaterThan(234);

    const topLeft = await applyImageWatermark(input, {
      enabled: true,
      text: 'AI-generated',
      position: 'top-left',
    });
    expect(await cornerMean(topLeft.buffer, 'top-left')).toBeLessThan(225);
    expect(await cornerMean(topLeft.buffer, 'bottom-right')).toBeGreaterThan(234);
  });

  it('burns the configured language from a watermark text map', async () => {
    const input = await solidImage(512, 512);
    const text = { en: '{{0}} Generated', nl: 'Gemaakt met {{0}}' };
    const english = await applyImageWatermark(input, {
      enabled: true,
      text,
      language: 'en',
      color: 'whiteTransparent',
      size: 'large',
      position: 'bottom-right',
    });
    const dutch = await applyImageWatermark(input, {
      enabled: true,
      text,
      language: 'nl',
      color: 'whiteTransparent',
      size: 'large',
      position: 'bottom-right',
    });
    expect(english.buffer.equals(dutch.buffer)).toBe(false);
    expect(dutch.type).toBe('image/png');
  });

  it('uses the UI language when watermark language is automatic', async () => {
    const input = await solidImage(512, 512);
    const text = { en: 'Company', nl: 'Bedrijf' };
    const options = {
      enabled: true,
      text,
      color: 'whiteTransparent' as const,
      size: 'large' as const,
      position: 'bottom-left' as const,
    };
    const automaticDutch = await applyImageWatermark(input, {
      ...options,
      language: 'auto',
      uiLanguage: 'nl-NL',
    });
    const dutch = await applyImageWatermark(input, {
      ...options,
      language: 'nl',
    });
    const automaticEnglish = await applyImageWatermark(input, {
      ...options,
      language: 'auto',
    });
    expect(automaticDutch.buffer.equals(dutch.buffer)).toBe(true);
    expect(automaticDutch.buffer.equals(automaticEnglish.buffer)).toBe(false);
  });

  it('keeps Dutch when Accept-Language starts with a quality value', async () => {
    const input = await solidImage(512, 512);
    const text = { en: 'Company', nl: 'Bedrijf' };
    const options = {
      enabled: true,
      text,
      color: 'whiteTransparent' as const,
      size: 'large' as const,
      position: 'bottom-left' as const,
    };
    const uiLanguage = requestUiLanguage({
      headers: { 'accept-language': 'nl;q=0.9,en;q=0.8' },
    });
    const automaticDutch = await applyImageWatermark(input, {
      ...options,
      language: 'auto',
      uiLanguage,
    });
    const dutch = await applyImageWatermark(input, {
      ...options,
      language: 'nl',
    });
    const automaticEnglish = await applyImageWatermark(input, {
      ...options,
      language: 'auto',
    });
    expect(uiLanguage).toBe('nl');
    expect(automaticDutch.buffer.equals(dutch.buffer)).toBe(true);
    expect(automaticDutch.buffer.equals(automaticEnglish.buffer)).toBe(false);
  });

  it('prefers a carried UI language over cookies and Accept-Language', () => {
    expect(
      requestUiLanguage({
        uiLanguage: 'nl-NL',
        cookies: { lang: 'en' },
        headers: { 'accept-language': 'en' },
      }),
    ).toBe('nl-NL');
  });

  it('normalizes EXIF orientation and preserves plain EXIF metadata on JPEG and PNG', async () => {
    const exif = { IFD0: { ImageDescription: 'plain-exif-marker' } };
    const rotatedJpeg = await sharp({
      create: { width: 400, height: 200, channels: 3, background: { r: 235, g: 240, b: 245 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6, exif })
      .toBuffer();

    const labelledJpeg = await applyImageWatermark(rotatedJpeg, {
      enabled: true,
      position: 'bottom-right',
    });
    const jpegMeta = await sharp(labelledJpeg.buffer).metadata();
    expect(labelledJpeg).toMatchObject({ width: 200, height: 400, type: 'image/jpeg' });
    expect(jpegMeta.orientation).toBe(1);
    expect(jpegMeta.exif?.includes(Buffer.from('plain-exif-marker'))).toBe(true);

    const exifPng = await sharp({
      create: {
        width: 320,
        height: 180,
        channels: 4,
        background: { r: 235, g: 240, b: 245, alpha: 1 },
      },
    })
      .png()
      .withExif(exif)
      .toBuffer();

    const labelledPng = await applyImageWatermark(exifPng, { enabled: true });
    const pngMeta = await sharp(labelledPng.buffer).metadata();
    expect(labelledPng.type).toBe('image/png');
    expect(pngMeta.exif?.includes(Buffer.from('plain-exif-marker'))).toBe(true);
  });

  it.each([
    ['RGBA PNG', { format: 'png' as const, channels: 4 as const }],
    ['grayscale PNG', { format: 'png' as const, gray: true }],
    ['WebP', { format: 'webp' as const }],
    ['GIF', { format: 'gif' as const }],
  ])('composites cleanly on %s', async (_label, options) => {
    const input = await solidImage(256, 256, options);
    const result = await applyImageWatermark(input, { enabled: true });
    expect(result.label).toBe('text');
    expect(result.width).toBe(256);
    expect(result.height).toBe(256);
    expect(result.type).toBe(`image/${options.format}`);
    expect(result.bytes).toBe(result.buffer.length);
  });

  it('rejects corrupt non-image bytes', async () => {
    await expect(
      applyImageWatermark(Buffer.from('not-an-image'), { enabled: true }),
    ).rejects.toThrow();
  });
});
