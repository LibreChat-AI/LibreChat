import zlib from 'node:zlib';
import type { AgentDetail } from '../agents.helpers';
import { cleanupAgent, createAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { fetchJson, getAccessToken } from '../helpers';
import { expect, test } from '../fixtures';

type AgentWithAvatar = AgentDetail & {
  avatar?: { filepath?: string; source?: string } | null;
};

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeLogoPng(size = 64): Buffer {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const half = size / 2;
  const radius = size * 0.34;
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - half;
      const dy = y - half;
      const inside = dx * dx + dy * dy <= radius * radius;
      const offset = row + 1 + x * 4;
      raw[offset] = inside ? 16 : 226;
      raw[offset + 1] = inside ? 163 : 232;
      raw[offset + 2] = inside ? 127 : 240;
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test.describe('agent avatar upload with percent filename', () => {
  test('uploads and persists an agent avatar whose filename contains % @scenario:agent-avatar-percent-filename', async ({
    page,
  }) => {
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agentName = uniqueAgentName('Percent Avatar');
    const agent = await createAgent(page, token, agentName);

    try {
      const form = await openAgentBuilder(page, { navigate: false });
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agentName }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(agentName);

      const fileInput = form.locator('input[type="file"][accept*=".png"]');
      await fileInput.setInputFiles({
        name: '50% logo.png',
        mimeType: 'image/png',
        buffer: makeLogoPng(),
      });

      const avatarImg = form.locator('img[alt="Agent avatar"]');
      await expect(avatarImg).toBeVisible();

      const uploadResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response
            .url()
            .includes(`/api/files/images/agents/${encodeURIComponent(agent.id)}/avatar`),
      );

      await form.getByRole('button', { name: 'Save', exact: true }).click();
      const uploadResponse = await uploadResponsePromise;
      expect(uploadResponse.status()).toBe(201);

      await expect(
        page.getByText('Successfully updated agent avatar', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('Failed to upload agent avatar', { exact: true })).toBeHidden();

      const persisted = await fetchJson<AgentWithAvatar>(
        page,
        `/api/agents/${encodeURIComponent(agent.id)}/expanded`,
        token,
      );
      expect(persisted.avatar?.filepath).toBeTruthy();

      await expect
        .poll(() => avatarImg.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
    } finally {
      await cleanupAgent(page, agent.id);
    }
  });
});
