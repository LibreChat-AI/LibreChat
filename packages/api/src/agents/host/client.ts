import { logger } from '@librechat/data-schemas';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Response } from 'express';
import type { RunHandover, RunHandoverProtocol } from './handover';
import { sendResponsesErrorResponse } from '../responses/service';
import { createErrorResponse } from '../openai/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { TURN_GENERATION_HEADER } from './generation';
import { releaseAgentStartup } from '../startup';
import { RUN_HANDOVER_PATHS } from './handover';
import { describePlugins } from './plugins';
import { NOT_TAKEN_HEADER } from './taken';
import { forbidRepeat } from '../repeat';
import { isTurn } from './turn';

/** Where runs execute, and the secret both sides know. */
export interface RunHostTarget {
  url: string;
  token: string;
}

/** No run process was ready to take the run, so nothing started and the caller may ask again. */
export const RUN_HOST_UNAVAILABLE = 'agent_host_unavailable';
/** The connection broke after the run was sent. Asking again could run it twice. */
export const RUN_OUTCOME_UNKNOWN = 'agent_run_outcome_unknown';

const RETRY_AFTER_SECONDS = '1';

/**
 * How the run process refuses a record of a version it does not know: status 503 with
 * `{ error: { code } }`. The other process can be of an older release, so neither may change.
 */
const UNSUPPORTED_RUN_HANDOVER = 'unsupported_run_handover';

/**
 * How long a connection may take to open. The run process is on the same private network, so one
 * that takes longer leads to a machine that is gone.
 */
const CONNECT_TIMEOUT_MS = 5_000;

/** The refusal of a record is far shorter. An answer that may be longer is not held back for it. */
const REFUSAL_BYTES = 1024;

/** Headers of one connection, which the caller's own connection sets for itself. */
const CONNECTION_HEADERS = new Set([
  'connection',
  'date',
  'keep-alive',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Said to the web process, which does not pass them on as they are. */
const OWN_HEADERS = new Set([TURN_GENERATION_HEADER, NOT_TAKEN_HEADER]);

function refuse(
  res: Response,
  protocol: RunHandoverProtocol,
  status: number,
  code: string,
  message: string,
): void {
  if (protocol === 'responses') {
    sendResponsesErrorResponse(res, status, message, 'server_error', code);
    return;
  }
  if (isTurn(protocol)) {
    /** The code the browser waits and asks again for, with the same request id. */
    const waits = status === 503;
    res.status(status).json({ code: waits ? 'SERVER_NOT_READY' : code, error: message });
    return;
  }
  res.status(status).json(createErrorResponse(message, 'server_error', code));
}

/**
 * Answers a run that no run process took, on either side of the hand-over. Queued work reads the
 * header: it waits for a run process, and nobody has to find out whether it started.
 */
export function refuseNotTaken(res: Response, protocol: RunHandoverProtocol): void {
  res.setHeader(NOT_TAKEN_HEADER, '1');
  refuseUnavailable(res, protocol);
}

/** Answers a turn that may be sent again with its request id, whether or not it was taken. */
function refuseUnavailable(res: Response, protocol: RunHandoverProtocol): void {
  res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
  refuse(res, protocol, 503, RUN_HOST_UNAVAILABLE, 'Agent runs are unavailable right now.');
}

function copyHeaders(headers: IncomingHttpHeaders, res: Response): void {
  for (const [name, value] of Object.entries(headers)) {
    if (value == null || CONNECTION_HEADERS.has(name) || OWN_HEADERS.has(name)) continue;
    /** The web process may have set cookies of its own on this answer. */
    if (name === 'set-cookie') res.append(name, value);
    else res.setHeader(name, value);
  }
}

function begin(answer: IncomingMessage, res: Response): void {
  releaseAgentStartup(res.req);
  res.status(answer.statusCode ?? 502);
  copyHeaders(answer.headers, res);
}

/** Writes the host's bytes as they arrive, no faster than the caller reads them. */
function relay(answer: IncomingMessage, res: Response, done: () => void): void {
  begin(answer, res);
  res.flushHeaders();
  answer.pipe(res);
  answer.once('end', done);
  /** Cut off, not ended: an ended answer would look complete to the caller. */
  answer.once('error', () => {
    res.destroy();
    done();
  });
}

function isOtherVersion(body: string): boolean {
  try {
    return JSON.parse(body)?.error?.code === UNSUPPORTED_RUN_HANDOVER;
  } catch {
    return false;
  }
}

/**
 * Passes on the refusal of a run. The run process says so itself when it was not ready to take it,
 * and while one of the two processes is already updated, the other refuses the record before it
 * reads the run. Nothing has started then, so a browser is asked to wait and send its turn again, as
 * when no host is there. Any other refusal can come from the run itself and stays as it is.
 */
function relayRefusal(
  answer: IncomingMessage,
  res: Response,
  protocol: RunHandoverProtocol,
  done: () => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  function collect(chunk: Buffer): void {
    size += chunk.length;
    if (size <= REFUSAL_BYTES) {
      chunks.push(chunk);
      return;
    }
    // A longer answer belongs to the run. Put the prefix back and stream it as usual.
    answer.pause();
    answer.off('data', collect);
    answer.unshift(chunk);
    if (chunks.length) answer.unshift(Buffer.concat(chunks));
    begin(answer, res);
    res.flushHeaders();
    answer.pipe(res);
  }
  answer.on('data', collect);
  answer.once('end', () => {
    if (size > REFUSAL_BYTES) return done();
    const body = Buffer.concat(chunks);
    const other = isOtherVersion(body.toString());
    if (other) logger.warn('[agent host] A run waits until both processes run the same release');
    if (other && isTurn(protocol)) {
      refuseNotTaken(res, protocol);
    } else {
      begin(answer, res);
      if (other || answer.headers[NOT_TAKEN_HEADER] === '1') res.setHeader(NOT_TAKEN_HEADER, '1');
      res.end(body);
    }
    done();
  });
  answer.once('error', () => {
    res.destroy();
    done();
  });
}

/**
 * Sends one run to the process that executes runs and passes its answer on. It is sent once:
 * after a connection was made nobody can tell whether the run started, so a failure is reported
 * and never repeated here. Settles when the answer has ended, for whatever reason, and rejects
 * when the run could not even be asked for.
 *
 * `node:http` rather than `fetch`, which gives up on an answer that takes over five minutes to
 * begin; a run that is not streamed may. Each run gets its own connection, because one that was
 * kept open can turn out closed only after the run was written to it. `onAnswer` gets the
 * headers of the answer as soon as it begins.
 */
export function sendRun(
  target: RunHostTarget,
  handover: RunHandover,
  res: Response,
  onAnswer?: (headers: IncomingHttpHeaders) => void,
): Promise<void> {
  return new Promise((resolve) => {
    /** Its 'close' has been, so nobody would stop the run. A queued response is delivered again. */
    if (res.destroyed) return resolve();
    const { protocol } = handover;
    const url = new URL(RUN_HANDOVER_PATHS[protocol], target.url);
    const body = Buffer.from(JSON.stringify(handover));
    let connected = false;
    let left = false;
    const open = url.protocol === 'https:' ? requestHttps : requestHttp;
    const upstream: ClientRequest = open(url, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: `Bearer ${target.token}`,
        'content-type': 'application/json',
        'content-length': body.length,
        ...describePlugins(),
      },
    });
    upstream.once('socket', (socket) => {
      socket.setNoDelay(true);
      const opening = setTimeout(
        () => upstream.destroy(new Error('The connection did not open in time')),
        CONNECT_TIMEOUT_MS,
      );
      socket.once('close', () => clearTimeout(opening));
      socket.once('connect', () => {
        clearTimeout(opening);
        connected = true;
      });
    });
    upstream.once('response', (answer) => {
      onAnswer?.(answer.headers);
      const refused =
        answer.statusCode === 503 && Number(answer.headers['content-length'] ?? 0) <= REFUSAL_BYTES;
      if (refused) relayRefusal(answer, res, protocol, resolve);
      else relay(answer, res, resolve);
    });
    upstream.once('error', (error) => {
      if (left || res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return resolve();
      }
      logger.error('[agent host] A run could not be handed over', {
        ...getSafeErrorMetadata(error),
        connected,
      });
      /** A chat turn with a request id starts once, however often it is asked for. */
      const repeatable = isTurn(protocol) && typeof handover.body.clientRequestId === 'string';
      if (connected && !repeatable) {
        forbidRepeat(res);
        refuse(
          res,
          protocol,
          502,
          RUN_OUTCOME_UNKNOWN,
          'The connection to the agent run was lost. It may have started.',
        );
      } else if (connected) {
        refuseUnavailable(res, protocol);
      } else {
        refuseNotTaken(res, protocol);
      }
      resolve();
    });
    /** A caller that leaves closes the host's connection too, which is how the run learns of it. */
    res.once('close', () => {
      if (res.writableFinished) return;
      left = true;
      upstream.destroy();
      resolve();
    });
    upstream.end(body);
  });
}
