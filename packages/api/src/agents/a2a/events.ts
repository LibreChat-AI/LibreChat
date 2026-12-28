import { parseSseStream, StreamResponse } from '@a2a-js/sdk';
import type { A2AFetch } from './fetch';
import { A2AFetchError, toStream } from './fetch';

const encoder = new TextEncoder();

function assertReadable(data: string): void {
  try {
    StreamResponse.fromJSON(JSON.parse(data));
  } catch {
    throw new A2AFetchError('event');
  }
}

async function* readEvents(response: Response): AsyncGenerator<Uint8Array> {
  for await (const { type, data } of parseSseStream(response)) {
    if (type !== 'error') assertReadable(data);
    yield encoder.encode(`event: ${type}\ndata: ${data.replaceAll('\n', '\ndata: ')}\n\n`);
  }
}

/**
 * Ends a stream at an event that cannot be read. Over HTTP+JSON the SDK would print such an event
 * to the console, and those are the remote agent's words.
 */
export const withReadableEvents = (fetch: A2AFetch): A2AFetch =>
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      const type = response.headers.get('content-type');
      if (!type?.startsWith('text/event-stream')) return response;
      return new Response(toStream(readEvents(response)), response);
    },
    { preconnect: () => undefined },
  );
