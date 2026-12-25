import { SSE } from 'sse.js';
import { request } from 'librechat-data-provider';
import type {
  ChatFrame,
  ChatEvent,
  ChatTransport,
  ChatErrorData,
  ChatStreamConnection,
  ChatTransportOptions,
  ChatTransportRequest,
} from 'librechat-data-provider';
import type { ChatHeaders } from './headers';
import { headersFailure, withHeaders } from './headers';
import { normalizeFrame } from './frames';

type StreamErrorEvent = MessageEvent & { responseCode?: number };
type StreamOpenEvent = Event & { responseCode?: number };
type ReadyStateChangeEvent = Event & { readyState?: number };
type EventCallback = (event: ChatEvent) => void;

const jsonHeaders = (token?: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

/** Parses one `message` event and emits it normalized; a frame that is not JSON is skipped. */
const emitFrame = (onEvent: EventCallback) => (e: MessageEvent) => {
  let frame: ChatFrame;
  try {
    frame = JSON.parse(e.data);
  } catch (error) {
    console.error('Skipping malformed stream frame:', error);
    return;
  }
  const event = normalizeFrame(frame);
  if (event) {
    onEvent(event);
  }
};

/** Parses one event named `attachment`, whose data is the attachment itself, not a frame. */
const emitAttachment = (onEvent: EventCallback) => (e: MessageEvent) => {
  try {
    onEvent({ type: 'attachment', data: JSON.parse(e.data) });
  } catch (error) {
    console.error(error);
  }
};

/**
 * Resolves to the refreshed token, `null` when the refresh failed, or `false` when it answered
 * with a two-factor setup credential, another account, or a stale auth generation and the stream
 * should not retry. An access token that expired first turns enrollment enforcement into a 401 the
 * stream cannot read, so the refresh is where enrollment surfaces: it succeeds without a token,
 * which is not a failure to report.
 */
async function refreshToken(requestGeneration?: number): Promise<string | null | false> {
  if (requestGeneration != null && request.getAuthGeneration?.() !== requestGeneration) {
    return false;
  }
  try {
    const refreshResponse = await request.refreshToken();
    if (requestGeneration != null && request.getAuthGeneration?.() !== requestGeneration) {
      return false;
    }
    if (request.redirectIfTwoFactorSetupPayload(refreshResponse)) {
      return false;
    }
    const refreshedToken = refreshResponse?.token ?? '';
    if (!refreshedToken) {
      throw new Error('Token refresh failed.');
    }
    if (request.rejectIfSessionIdentityMismatch?.(refreshResponse, refreshedToken)) {
      return false;
    }
    return refreshedToken;
  } catch (error) {
    if (requestGeneration != null && request.getAuthGeneration?.() !== requestGeneration) {
      return false;
    }
    /* token refresh failed, continue handling the original 401 */
    console.log(error);
    return null;
  }
}

/**
 * Enrollment enforcement answers the stream with a 403 no retry can clear, and this raw XHR
 * bypasses the fetch interceptor that turns it into the setup redirect elsewhere.
 */
const isTwoFactorSetupRefusal = (e: StreamErrorEvent): boolean =>
  e.responseCode === 403 && request.redirectIfTwoFactorSetupPayload(e.data);

/**
 * An HTTP failure body is often empty or HTML, so one that is not JSON is
 * `undefined`. An error event the server wrote keeps its raw text instead.
 */
function parseErrorBody(body: unknown, status?: number): ChatErrorData | undefined {
  if (typeof body !== 'string' || body === '') {
    return undefined;
  }
  try {
    return JSON.parse(body);
  } catch {
    return status == null ? body : undefined;
  }
}

/** The host's headers with the transport's own set over them. */
const merge = (host: Record<string, string>, owned: Record<string, string>) => {
  const fields = new Headers(host);
  for (const [name, value] of Object.entries(owned)) fields.set(name, value);
  return Object.fromEntries(fields);
};

/**
 * POSTs the turn with `sse.js` and normalizes what comes back. Owns the wire:
 * frame parsing, named `attachment`/`error` events, and one token refresh and
 * retry on a 401. A frame that is not JSON is logged and skipped, so the
 * frames behind it in the same chunk still dispatch.
 *
 * With `headers`, the host's callback is called for every send and every
 * attachment. One that returns a promise opens the connection once it
 * resolves; an abort meanwhile emits `{ type: 'abort' }` and opens nothing,
 * and a callback that throws or rejects emits an `error` whose data has the
 * code `ERR_HEADERS`.
 */
export function createSSETransport({
  token,
  headers,
}: {
  token?: string;
  headers?: ChatHeaders;
}): ChatTransport {
  return {
    send(request, options) {
      if (options.signal.aborted) {
        return;
      }
      if (!headers) {
        post(request, options, jsonHeaders(token));
        return;
      }
      withHeaders(headers, options.signal, {
        connect: (host) =>
          post(request, options, merge(host, { 'Content-Type': 'application/json' })),
        fail: () => options.onEvent({ type: 'error', data: headersFailure }),
        cancel: () => options.onEvent({ type: 'abort' }),
      });
    },

    reconnectToStream(request, options): ChatStreamConnection {
      if (options.signal.aborted) {
        return { closed: true };
      }
      if (!headers) {
        const { headers: protocol } = request;
        return attach(request.url, options, {
          ...(token && { Authorization: `Bearer ${token}` }),
          ...protocol,
        });
      }
      /** Until the host's headers resolve, the attachment is pending, not closed. */
      let connection: ChatStreamConnection | undefined;
      let ended = false;
      withHeaders(headers, options.signal, {
        connect: (host) => {
          connection = attach(request.url, options, merge(host, request.headers ?? {}));
        },
        fail: () => {
          ended = true;
          options.onEvent({ type: 'error', data: headersFailure });
        },
        cancel: () => {
          ended = true;
          options.onEvent({ type: 'abort' });
        },
      });
      return {
        get closed() {
          return ended || connection?.closed === true;
        },
      };
    },
  };

  function post(
    { server, payload }: ChatTransportRequest,
    { signal, onEvent }: ChatTransportOptions,
    fields: Record<string, string>,
  ): void {
    const sse = new SSE(server, {
      payload: JSON.stringify(payload),
      headers: fields,
    });

    sse.addEventListener('open', () => {
      onEvent({ type: 'open' });
    });

    sse.addEventListener('attachment', emitAttachment(onEvent));

    sse.addEventListener('message', emitFrame(onEvent));

    let refreshed = false;
    /** sse.js marks the connection closed on a 401, but the turn is still
     * live until the retry settles, so an abort meanwhile must still cancel. */
    let refreshing = false;
    const requestGeneration = request.getAuthGeneration?.();
    sse.addEventListener('error', async (e: StreamErrorEvent) => {
      if (!headers && isTwoFactorSetupRefusal(e)) {
        return;
      }
      if (!headers && e.responseCode === 401 && !refreshed) {
        refreshed = true;
        refreshing = true;
        const refreshedToken = await refreshToken(requestGeneration);
        refreshing = false;
        if (signal.aborted || refreshedToken === false) {
          return;
        }
        if (refreshedToken) {
          sse.headers = jsonHeaders(refreshedToken);
          request.dispatchTokenUpdatedEvent(refreshedToken);
          sse.stream();
          return;
        }
      }

      let data: ChatErrorData | null | undefined;
      try {
        data = JSON.parse(e.data);
      } catch (error) {
        console.error(error);
        console.log(e);
      }
      onEvent({ type: 'error', data });
    });

    sse.addEventListener('cancel', () => {
      onEvent({ type: 'abort' });
    });

    signal.addEventListener(
      'abort',
      () => {
        const wasOpen = sse.readyState <= 1 || refreshing;
        sse.close();
        if (wasOpen) {
          // @ts-expect-error sse.js declares dispatchEvent as (type, listener); it takes an event
          sse.dispatchEvent(new Event('cancel'));
        }
      },
      { once: true },
    );

    sse.stream();
  }

  function attach(
    url: string,
    { signal, onEvent }: ChatTransportOptions,
    fields: Record<string, string>,
  ): ChatStreamConnection {
    const sse = new SSE(url, {
      headers: fields,
      method: 'GET',
    });

    /**
     * sse.js closes a 2xx body that simply ends without dispatching
     * anything, so the frames decide what that means: after `final` it is
     * the ordinary end of the stream, before it an intermediary dropped the
     * connection underneath the attachment. `failureSeen` is set by every
     * `error` and `abort` (including a 401 whose refresh restreams), so the
     * silent close below does not add a second verdict to one they already
     * accounted for; `open` clears it for the refreshed reattachment.
     */
    let final = false;
    let failureSeen = false;
    const dispatch = (event: ChatEvent) => {
      final ||= event.type === 'final';
      onEvent(event);
    };

    /**
     * sse.js announces every response once its headers arrive, whatever it answered. Only one
     * that carries the stream has opened it: a gateway's 502 or a 404 is the failure the
     * `error` behind it reports, and told as an open first it would read as a connection made
     * and then lost, which starts a caller's count of failed attempts over at every answer.
     */
    sse.addEventListener('open', (e: StreamOpenEvent) => {
      if (e.responseCode != null && (e.responseCode < 200 || e.responseCode >= 300)) {
        return;
      }
      failureSeen = false;
      dispatch({ type: 'open' });
    });

    sse.addEventListener('attachment', emitAttachment(dispatch));

    sse.addEventListener('message', emitFrame(dispatch));

    let refreshed = false;
    const requestGeneration = request.getAuthGeneration?.();
    sse.addEventListener('error', async (e: StreamErrorEvent) => {
      failureSeen = true;
      if (!headers && isTwoFactorSetupRefusal(e)) {
        return;
      }
      if (!headers && e.responseCode === 401 && !refreshed) {
        refreshed = true;
        const refreshedToken = await refreshToken(requestGeneration);
        if (signal.aborted || refreshedToken === false) {
          return;
        }
        if (refreshedToken) {
          sse.headers = { ...sse.headers, Authorization: `Bearer ${refreshedToken}` };
          request.dispatchTokenUpdatedEvent(refreshedToken);
          sse.stream();
          return;
        }
      }
      dispatch({
        type: 'error',
        status: e.responseCode,
        data: parseErrorBody(e.data, e.responseCode),
      });
    });

    /** sse.js dispatches `abort` when the XHR is cancelled, by our close or by the user agent. */
    sse.addEventListener('abort', () => {
      failureSeen = true;
      dispatch(signal.aborted ? { type: 'abort' } : { type: 'error', status: 0 });
    });

    sse.addEventListener('readystatechange', (e: ReadyStateChangeEvent) => {
      if (e.readyState !== SSE.CLOSED || final || failureSeen) {
        return;
      }
      dispatch({ type: 'error', status: 0 });
    });

    signal.addEventListener('abort', () => sse.close(), { once: true });

    sse.stream();

    return {
      get closed() {
        return sse.readyState === SSE.CLOSED;
      },
    };
  }
}
