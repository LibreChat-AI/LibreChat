import fetch from 'node-fetch';
import { createSSRFSafeAgents, createSSRFSafeNodeProxyAgent } from '~/auth/agent';
import { SERVICE_REQUEST_TIMEOUT_MS } from '~/utils/timeouts';

const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

interface AvatarDownloadOptions {
  resolveProxy: (url: URL) => string | undefined;
  headers?: Record<string, string>;
}

function createAvatarAgent(url: URL, signal: AbortSignal, proxy?: string) {
  if (proxy) {
    const agent = createSSRFSafeNodeProxyAgent(proxy, null, { allowProxyDns: true });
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
