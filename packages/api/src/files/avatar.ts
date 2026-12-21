import fetch from 'node-fetch';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';

const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

interface AvatarDownloadOptions {
  resolveProxy: (url: URL) => string | undefined;
  headers?: Record<string, string>;
}

function createAvatarAgent(url: URL, signal: AbortSignal, options: AvatarDownloadOptions) {
  const proxy = url.protocol === 'https:' && options.resolveProxy(url);
  if (proxy) {
    // Pin CONNECT to a checked address and bound tunnel setup before node-fetch gets a socket.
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

  const signal = AbortSignal.timeout(5000);
  const agent = createAvatarAgent(url, signal, options);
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
