import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { context, isSpanContextValid, trace, SpanStatusCode } from '@opentelemetry/api';
import type {
  AgentDispatchKey,
  AgentDispatchReceipt,
  AgentDispatchReceipts,
} from '@librechat/data-schemas';
import type { Span, SpanContext } from '@opentelemetry/api';
import type { Writable } from 'node:stream';
import type { AgentExecutionEnrollment, AgentProviderStartReceipt } from './lifecycle';
import type { AgentRunEnvelope, AgentRunPrincipal } from '../envelope';
import type { AgentExecutionConnection } from './host';
import type { RemoteAgentLifecycle } from './ports';
import { AgentTransportFailure } from './transportFailure';
import { createAgentRunEnvelope } from '../envelope';
import { createAgentByteOutput } from './byteOutput';

export interface AgentDispatchIdentity {
  runId: string;
  nonce: string;
  deadline: number;
  traceId: string;
  parentSpanId: string;
  traceFlags: number;
}

/** Only authenticated ingress holds the dispatch nonce. It never enters the envelope or trace. */
export function mintAgentDispatchIdentity(
  protocol: AgentRunEnvelope['protocol'],
  deadline: number,
  parent: SpanContext | undefined = trace.getActiveSpan()?.spanContext(),
): AgentDispatchIdentity {
  return {
    runId: (protocol === 'responses' ? 'resp_' : 'chatcmpl-') + randomUUID(),
    nonce: randomBytes(32).toString('hex'),
    deadline,
    traceId:
      parent && isSpanContextValid(parent) ? parent.traceId : randomBytes(16).toString('hex'),
    parentSpanId:
      parent && isSpanContextValid(parent) ? parent.spanId : randomBytes(8).toString('hex'),
    traceFlags: parent && isSpanContextValid(parent) ? parent.traceFlags & 1 : 0,
  };
}

export interface AgentDispatchExecution {
  envelope: AgentRunEnvelope;
  connection: AgentExecutionConnection;
  signal: AbortSignal;
  lifecycle: Required<Pick<RemoteAgentLifecycle, 'onProviderStarted' | 'afterSettle' | 'runId'>> &
    Pick<RemoteAgentLifecycle, 'captureTerminalOutcome'>;
  writer: ReturnType<typeof createAgentByteOutput>['writer'];
  json: (value: unknown) => void;
  begin: () => void;
  end: () => void;
  /** Server-owned tracing tuple. A deployment may add span observers in its host factory. */
  correlation: { traceId: string; requestId: string; runId: string };
}

export interface LocalAgentDispatch {
  receipt(): Promise<AgentDispatchReceipt | undefined>;
  cancel(attempt?: AgentProviderStartReceipt): Promise<AgentDispatchReceipt | undefined>;
  run(
    sink: Writable,
    execute: (context: AgentDispatchExecution) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{ executed: boolean; pending?: true; receipt?: AgentDispatchReceipt }>;
}

export interface LocalAgentRunTransport {
  ready(): Promise<boolean>;
  drain(): void;
  abortRemaining(): void;
  shutdown(graceMs: number, settleMs: number): Promise<number>;
  readonly inFlight: number;
  bind(
    envelope: AgentRunEnvelope,
    principal: AgentRunPrincipal,
    identity: AgentDispatchIdentity,
  ): LocalAgentDispatch;
}

export function createLocalAgentRunTransport(options: {
  deployment: string;
  receipts: AgentDispatchReceipts;
  maxRunMs: number;
  maxBufferedBytes: number;
  writeStallMs: number;
  maxBodyBytes: number;
  maxConcurrentRuns: number;
  authorityReady: () => Promise<boolean>;
}): LocalAgentRunTransport {
  const { receipts, deployment, maxRunMs, maxBodyBytes } = options;
  for (const limit of [
    maxRunMs,
    maxBodyBytes,
    options.maxBufferedBytes,
    options.writeStallMs,
    options.maxConcurrentRuns,
  ]) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 0x7fffffff)
      throw new RangeError('Invalid dispatch limit');
  }
  if (!deployment) throw new Error('Missing dispatch deployment');
  const owners = new Map<string, AbortController>();
  const active = new Map<
    string,
    { binding: string; abort: AbortController; done: Promise<void> }
  >();
  let accepting = true;
  let shuttingDown = false;
  const authorityReady = () => options.authorityReady().catch(() => false);
  return {
    async ready() {
      if (!accepting) return false;
      let timer: NodeJS.Timeout | undefined;
      try {
        const dependencies = async () =>
          (await authorityReady()) &&
          (await receipts.ready().then(
            () => accepting,
            () => false,
          ));
        return await Promise.race([
          dependencies(),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), maxRunMs);
            timer.unref();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    drain() {
      accepting = false;
    },
    abortRemaining() {
      shuttingDown = true;
      accepting = false;
      for (const { abort } of active.values()) abort.abort();
    },
    async shutdown(graceMs, settleMs) {
      for (const timeout of [graceMs, settleMs]) {
        if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 0x7fffffff)
          throw new RangeError('Invalid shutdown timeout');
      }
      shuttingDown = true;
      accepting = false;
      const untilIdle = async (ms: number) => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.all([...active.values()].map((owner) => owner.done)),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, ms);
              timer.unref();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      await untilIdle(graceMs);
      for (const { abort } of active.values()) abort.abort();
      await untilIdle(settleMs);
      return active.size;
    },
    get inFlight() {
      return active.size;
    },

    /** Principal is supplied by authenticated ingress. Bind a detached, validated copy exactly once. */
    bind(input: AgentRunEnvelope, principal: AgentRunPrincipal, identity: AgentDispatchIdentity) {
      if (
        input.version !== 1 ||
        input.principal.userId !== principal.userId ||
        input.principal.tenantId !== principal.tenantId ||
        input.principal.role !== principal.role
      )
        throw new Error('Agent dispatch identity mismatch');
      const { runId, nonce, deadline, traceId, parentSpanId, traceFlags } = identity;
      const prefix = input.protocol === 'responses' ? 'resp_' : 'chatcmpl-';
      if (
        !runId.startsWith(prefix) ||
        runId.length > 128 ||
        !/^[A-Za-z0-9_-]+$/.test(runId) ||
        !/^[a-f0-9]{64}$/.test(nonce) ||
        !isSpanContextValid({ traceId, spanId: parentSpanId, traceFlags }) ||
        (traceFlags !== 0 && traceFlags !== 1) ||
        !Number.isSafeInteger(deadline) ||
        deadline > Date.now() + maxRunMs
      )
        throw new Error('Invalid agent dispatch identity');
      const base = {
        requestId: input.requestId,
        receivedAt: input.receivedAt,
        principal: { ...principal, id: principal.userId },
      };
      const envelope =
        input.protocol === 'responses'
          ? createAgentRunEnvelope({ ...base, protocol: input.protocol, payload: input.payload })
          : createAgentRunEnvelope({ ...base, protocol: input.protocol, payload: input.payload });
      const encoded = JSON.stringify(envelope);
      if (Buffer.byteLength(encoded) > maxBodyBytes)
        throw new Error('Agent dispatch body too large');
      const binding = createHmac('sha256', Buffer.from(nonce, 'hex'))
        .update(JSON.stringify([deployment, runId, deadline, traceId, parentSpanId, traceFlags]))
        .update(encoded)
        .digest('hex');
      const key: AgentDispatchKey = { runId, binding, expiresAt: new Date(deadline + maxRunMs) };
      const receipt = () => receipts.read(key).catch(() => undefined);
      const unavailable = () => {
        throw new AgentTransportFailure('execution_receipt_unavailable', false);
      };
      const insert = (phase: 'admitted' | 'rejected') =>
        receipts.insert(key, phase).catch(unavailable);

      return {
        receipt,
        async cancel(attempt?: AgentProviderStartReceipt) {
          const pending = active.get(runId);
          if ((pending && pending.binding !== binding) || (attempt && attempt.runId !== runId)) {
            return undefined;
          }
          if (Date.now() < deadline && !attempt && (await insert('rejected'))) return receipt();
          if (!attempt)
            await receipts.advance(key, 'admitted', { phase: 'rejected' }).catch(unavailable);
          const current = await receipt();
          if (
            !current ||
            (attempt &&
              ((current.phase !== 'started' && current.phase !== 'terminal') ||
                current.attempt.providerExecutionId !== attempt.providerExecutionId ||
                current.attempt.createdAt !== attempt.createdAt))
          )
            return undefined;
          if (current.phase === 'started' && !owners.has(binding)) return undefined;
          if (current.phase !== 'terminal') owners.get(binding)?.abort();
          return current;
        },
        async run(
          sink: Writable,
          execute: (context: AgentDispatchExecution) => Promise<void>,
          signal?: AbortSignal,
        ): Promise<{ executed: boolean; pending?: true; receipt?: AgentDispatchReceipt }> {
          if (Date.now() >= deadline) return { executed: false };
          const pending = active.get(runId);
          if (pending) {
            // This is a local observation. Only the durable receipt proves the start disposition.
            if (pending.binding === binding) return { executed: false, pending: true };
            return { executed: false };
          }
          if (shuttingDown || active.size >= options.maxConcurrentRuns) return { executed: false };
          const abort = new AbortController();
          const stop = () => abort.abort();
          const canAdmit = accepting && !signal?.aborted && !sink.destroyed && !sink.writableEnded;
          let settled!: () => void;
          const done = new Promise<void>((resolve) => {
            settled = resolve;
          });
          const admission = { binding, abort, done };
          active.set(runId, admission);
          let responseStarted = false;
          const interruptedWait = new Promise<never>((_resolve, reject) => {
            abort.signal.addEventListener(
              'abort',
              () => {
                reject(
                  new AgentTransportFailure(
                    abort.signal.reason === 'deadline'
                      ? 'execution_deadline'
                      : 'execution_host_unavailable',
                    responseStarted,
                  ),
                );
              },
              { once: true },
            );
          });
          const timer = setTimeout(
            () => abort.abort('deadline'),
            Math.max(1, deadline - Date.now()),
          );
          timer.unref();
          signal?.addEventListener('abort', stop, { once: true });
          // A peer may disappear while authority or the durable admission write is pending.
          const disconnected = () => {
            if (!sink.writableFinished) stop();
          };
          sink.on('close', disconnected);
          sink.on('error', disconnected);

          const perform = async () => {
            if (
              !canAdmit ||
              !(await authorityReady()) ||
              !accepting ||
              abort.signal.aborted ||
              Date.now() >= deadline
            ) {
              await insert('rejected');
              return { executed: false, receipt: await receipt() };
            }
            if (!(await insert('admitted'))) return { executed: false, receipt: await receipt() };
            owners.set(binding, abort);
            let span: Span | undefined;
            const bytes = createAgentByteOutput(sink, options, stop, () => {
              responseStarted = true;
              span?.addEvent('output.committed');
            });
            let executionOwner: AgentExecutionEnrollment | undefined;
            const interrupted = () => {
              executionOwner?.cancelDispatchedAttempt();
              span?.addEvent('execution.abort');
              bytes.abort();
            };
            abort.signal.addEventListener('abort', interrupted, { once: true });
            const close = {
              isClosed: () => abort.signal.aborted,
              onClose: (cb: () => void) => {
                abort.signal.addEventListener('abort', cb, { once: true });
                return () => abort.signal.removeEventListener('abort', cb);
              },
            };
            let started: AgentProviderStartReceipt | undefined;
            try {
              // Drain, disconnect, cancellation or expiry can race the initial storage write.
              if (
                (await receipt())?.phase !== 'admitted' ||
                !accepting ||
                abort.signal.aborted ||
                Date.now() >= deadline
              ) {
                await receipts.advance(key, 'admitted', { phase: 'rejected' }).catch(unavailable);
                return { executed: false, receipt: await receipt() };
              }
              const ancestor = trace.setSpanContext(context.active(), {
                traceId,
                spanId: parentSpanId,
                traceFlags,
              });
              span = trace.getTracer('librechat.agents').startSpan(
                'agent.dispatch',
                {
                  attributes: { 'agent.run.id': runId, 'agent.request.id': envelope.requestId },
                },
                ancestor,
              );
              span.addEvent('execution.admitted');
              try {
                await context.with(trace.setSpan(ancestor, span), () =>
                  execute({
                    envelope,
                    signal: abort.signal,
                    connection: close,
                    writer: bytes.writer,
                    json: (value) => {
                      bytes.writer.write(JSON.stringify(value));
                      bytes.end();
                    },
                    begin: bytes.begin,
                    end: bytes.end,
                    correlation: { traceId, requestId: envelope.requestId, runId },
                    lifecycle: {
                      runId,
                      captureTerminalOutcome: true,
                      onProviderStarted: async (execution, attempt) => {
                        if (
                          attempt.runId !== runId ||
                          abort.signal.aborted ||
                          Date.now() >= deadline ||
                          !(await receipts.advance(key, 'admitted', { phase: 'started', attempt }))
                        )
                          throw new Error('Agent dispatch start refused');
                        started = attempt;
                        executionOwner = execution;
                        span?.addEvent('execution.started');
                        if (abort.signal.aborted || Date.now() >= deadline) {
                          execution.cancelDispatchedAttempt();
                          throw new Error('Agent dispatch cancelled');
                        }
                      },
                      afterSettle: async (execution) => {
                        if (!started) return;
                        const outcome = execution.terminalOutcome;
                        if (!outcome)
                          throw new Error('Agent dispatch terminal outcome unavailable');
                        if (
                          !(await receipts.advance(key, started, {
                            phase: 'terminal',
                            attempt: started,
                            outcome,
                          }))
                        )
                          throw new Error('Agent dispatch settlement unavailable');
                        span?.addEvent('execution.settled', { 'agent.outcome': outcome });
                      },
                    },
                  }),
                );
                bytes.end();
                await bytes.done;
              } catch {
                span.setStatus({ code: SpanStatusCode.ERROR });
                throw new AgentTransportFailure(
                  Date.now() >= deadline ? 'execution_deadline' : 'execution_host_unavailable',
                  bytes.committed,
                );
              } finally {
                span.end();
              }
            } finally {
              abort.signal.removeEventListener('abort', interrupted);
              if (!bytes.writer.writableEnded) bytes.dispose();
              // CAS cannot overwrite a start whose storage acknowledgement was lost.
              // An unavailable fence remains ambiguous. Only a confirmed rejected receipt is final.
              if (!started)
                await receipts.advance(key, 'admitted', { phase: 'rejected' }).catch(() => false);
              owners.delete(binding);
            }
            return { executed: true, receipt: await receipt() };
          };
          const operation = perform().finally(() => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            sink.off('close', disconnected);
            sink.off('error', disconnected);
            active.delete(runId);
            settled();
          });
          return Promise.race([operation, interruptedWait]);
        },
      };
    },
  };
}
