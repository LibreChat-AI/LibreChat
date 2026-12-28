import sharp from 'sharp';
import { expect, test } from '@playwright/test';
import { prepareGeneratedImage } from '../../../../packages/api/src/files/resize';
import { fileConfigSchema } from '../../../../packages/data-provider/src/file-config';

async function lightPng(width = 512, height = 512): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 235, g: 240, b: 245 } },
  })
    .png()
    .toBuffer();
}

async function resizeStub(input: Buffer) {
  const resized = await sharp(input)
    .rotate()
    .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
    .toBuffer();
  const meta = await sharp(resized).metadata();
  return {
    buffer: resized,
    bytes: resized.length,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    type: meta.format ? `image/${meta.format}` : undefined,
  };
}

async function cornerMean(buffer: Buffer, corner: 'top-left' | 'bottom-right'): Promise<number> {
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const patchW = Math.floor(width / 3);
  const patchH = Math.floor(height / 4);
  const left = corner === 'top-left' ? 0 : width - patchW;
  const top = corner === 'top-left' ? 0 : height - patchH;
  const crop = await sharp(buffer).extract({ left, top, width: patchW, height: patchH }).toBuffer();
  const stats = await sharp(crop).stats();
  return stats.channels[0].mean;
}

test('watermark is off by default and adds a visible corner pill for built-in image tools when enabled @scenario:watermark-off-unchanged-and-builtin-labeled', async () => {
  const input = await lightPng(512, 512);
  const offConfig = fileConfigSchema.parse({ imageGeneration: {} });
  const offResult = await prepareGeneratedImage(input, {
    setting: offConfig.imageGeneration,
    endpoint: 'openAI',
    toolName: 'image_gen_oai',
    resize: resizeStub,
  });
  expect(await cornerMean(offResult.buffer, 'bottom-right')).toBeGreaterThan(234);

  const onConfig = fileConfigSchema.parse({
    imageGeneration: {
      watermark: { enabled: true, text: 'AI-generated', position: 'bottom-right' },
    },
  });
  const onResult = await prepareGeneratedImage(input, {
    setting: onConfig.imageGeneration,
    endpoint: 'openAI',
    toolName: 'image_gen_oai',
    resize: resizeStub,
  });
  expect(onResult.buffer.equals(offResult.buffer)).toBe(false);
  expect(await cornerMean(onResult.buffer, 'bottom-right')).toBeLessThan(225);
  expect(await cornerMean(onResult.buffer, 'top-left')).toBeGreaterThan(234);
});

test('watermark gates MCP outputs behind includeMcp and rejects keepOriginal conflict @scenario:watermark-mcp-gate-and-keep-original-conflict', async () => {
  const input = await lightPng(512, 512);
  const mcpOff = fileConfigSchema.parse({
    imageGeneration: { watermark: { enabled: true } },
  });
  const skipped = await prepareGeneratedImage(input, {
    setting: mcpOff.imageGeneration,
    endpoint: 'openAI',
    toolName: 'render_mcp_studio',
    resize: resizeStub,
  });
  expect(await cornerMean(skipped.buffer, 'bottom-right')).toBeGreaterThan(234);

  const mcpOn = fileConfigSchema.parse({
    imageGeneration: { watermark: { enabled: true, includeMcp: true } },
  });
  const labelled = await prepareGeneratedImage(input, {
    setting: mcpOn.imageGeneration,
    endpoint: 'openAI',
    toolName: 'render_mcp_studio',
    resize: resizeStub,
  });
  expect(await cornerMean(labelled.buffer, 'bottom-right')).toBeLessThan(225);

  const conflict = fileConfigSchema.safeParse({
    imageGeneration: { keepOriginal: true, watermark: { enabled: true } },
  });
  expect(conflict.success).toBe(false);
});

test('user-configurable watermark leaves keepOriginal bytes unlabeled at save @scenario:watermark-user-configurable-keep-original', async () => {
  const input = await lightPng(512, 512);
  const overlayConfig = fileConfigSchema.parse({
    imageGeneration: {
      keepOriginal: true,
      watermark: { enabled: true, userConfigurable: true, text: 'AI-generated' },
    },
  });
  const overlayResult = await prepareGeneratedImage(input, {
    setting: overlayConfig.imageGeneration,
    endpoint: 'openAI',
    toolName: 'image_gen_oai',
    resize: resizeStub,
  });
  expect(await cornerMean(overlayResult.buffer, 'bottom-right')).toBeGreaterThan(234);
});
