import sharp from 'sharp';
import fetch from 'node-fetch';
import { logger } from '@librechat/data-schemas';
import { EImageOutputType } from 'librechat-data-provider';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';
import { SERVICE_REQUEST_TIMEOUT_MS } from '~/utils/timeouts';
import { sniffImageMimeType } from './mime';
import { readImageSize } from './resize';

const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

interface AvatarDownloadOptions {
  resolveProxy: (url: URL) => string | undefined;
  headers?: Record<string, string>;
}

function createAvatarAgent(url: URL, signal: AbortSignal, proxy?: string) {
  if (proxy) {
    const agent = createSSRFSafeNodeProxyAgent(proxy);
    agent.connectOpts.signal = signal;
    return agent;
  }

  const { httpAgent, httpsAgent } = createSSRFSafeAgents(null, null, { blockLiteralHosts: true });
  return url.protocol === 'https:' ? httpsAgent : httpAgent;
}

/** Profile URLs can be user-controlled. Providers authorize any headers for this origin only. */
export async function fetchAvatarBuffer(
  input: string,
  options: AvatarDownloadOptions,
): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Invalid avatar URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Refusing to fetch avatar over ${url.protocol}`);
  }

  const proxy = url.protocol === 'https:' ? options.resolveProxy(url) : undefined;
  // A local resolver can take five seconds to report EAI_AGAIN before CONNECT can start.
  const signal = AbortSignal.timeout(proxy ? SERVICE_REQUEST_TIMEOUT_MS : 5000);
  const agent = createAvatarAgent(url, signal, proxy);
  try {
    const response = await fetch(url.href, {
      headers: options.headers,
      agent,
      signal,
      redirect: 'error',
      size: MAX_AVATAR_BYTES,
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch image from URL. Status: ${response.status}`);
    }

    const length = Number.parseInt(response.headers.get('content-length') ?? '0', 10);
    if (length > MAX_AVATAR_BYTES) {
      throw new Error(`Avatar response too large: ${length} bytes`);
    }

    const buffer = await response.buffer();
    if (buffer.length > MAX_AVATAR_BYTES) {
      throw new Error(`Avatar response too large: ${buffer.length} bytes`);
    }
    return buffer;
  } finally {
    agent.destroy();
  }
}

/**
 * Turns an avatar upright, cuts it to a square and makes it small. A GIF keeps its frames and its
 * format.
 *
 * @param input - The image, or the address to fetch it from.
 * @param resolveProxy - The proxy that an address is fetched through, if any.
 * @param fetchOptions - Headers for a trusted avatar address.
 */
export async function resizeAvatar({
  userId,
  input,
  resolveProxy,
  desiredFormat = EImageOutputType.PNG,
  fetchOptions,
}: {
  userId: string;
  input: string | Buffer;
  resolveProxy: AvatarDownloadOptions['resolveProxy'];
  desiredFormat?: `${EImageOutputType}`;
  fetchOptions?: { headers?: Record<string, string> };
}): Promise<Buffer> {
  try {
    if (userId === undefined) {
      throw new Error('User ID is undefined');
    }
    if (typeof input !== 'string' && !Buffer.isBuffer(input)) {
      throw new Error('Invalid input type. Expected URL or Buffer.');
    }
    const image =
      typeof input === 'string'
        ? await fetchAvatarBuffer(input, { headers: fetchOptions?.headers, resolveProxy })
        : input;
    const { width, height } = await readImageSize(image);
    const side = Math.min(width, height);
    const square = {
      left: Math.floor((width - side) / 2),
      top: Math.floor((height - side) / 2),
      width: side,
      height: side,
    };
    if (sniffImageMimeType(image) === 'image/gif') {
      return await sharp(image, { animated: true })
        .extract(square)
        .resize(250, 250)
        .gif()
        .toBuffer();
    }
    const squared = await sharp(image).rotate().extract(square).toBuffer();
    return await sharp(squared).resize({ width: 150 }).toFormat(desiredFormat).toBuffer();
  } catch (error) {
    logger.error('Error uploading the avatar:', error);
    throw error;
  }
}
