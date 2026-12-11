import type { Writable } from 'node:stream';
import type {
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteResponsesOutput,
  RemoteAgentLifecycle,
} from './ports';
import type { AgentDispatchExecution, LocalAgentDispatch } from './localDispatch';
import type { AgentRunEnvelope } from '../envelope';

type Host = RemoteAgentHost<RemoteChatOutput | RemoteResponsesOutput>;
type Dispatch = (
  dispatch: LocalAgentDispatch,
  sink: Writable,
  createHost: (context: AgentDispatchExecution) => Promise<Host>,
  signal?: AbortSignal,
) => ReturnType<LocalAgentDispatch['run']>;

/** Run the foreground executor with a fresh authenticated host and a single bounded byte sink. */
export function createRemoteAgentDispatcher(
  execute: (envelope: AgentRunEnvelope, host: Host) => Promise<unknown>,
): Dispatch {
  return (dispatch, sink, createHost, signal) =>
    dispatch.run(
      sink,
      async (context) => {
        const host = await createHost(context);
        const { envelope } = context;
        const { user } = host.services;
        if (
          user.id !== envelope.principal.userId ||
          (user.tenantId ?? undefined) !== envelope.principal.tenantId ||
          user.role !== envelope.principal.role
        ) {
          await host.services.release?.();
          throw new Error('Agent dispatch host identity mismatch');
        }
        const hooks = host.lifecycle;
        const lifecycle: RemoteAgentLifecycle = {
          ...hooks,
          ...context.lifecycle,
          async onProviderStarted(execution, attempt) {
            await context.lifecycle.onProviderStarted(execution, attempt);
            await hooks?.onProviderStarted?.(execution, attempt);
          },
          async afterSettle(execution, error) {
            await hooks?.afterSettle?.(execution, error);
            await context.lifecycle.afterSettle(execution, error);
          },
        };
        const output = {
          ...host.output,
          beginStream: () => {
            context.begin();
            host.output.beginStream();
          },
          writer: context.writer,
          json: context.json,
          end: context.end,
          connection: context.connection,
        };
        if (envelope.protocol === 'responses' && 'createRuntime' in output) {
          const createRuntime = output.createRuntime;
          output.createRuntime = (deps) => {
            const runtime = createRuntime(deps);
            if (runtime.background || envelope.payload.background) {
              throw new Error('Background execution requires its enrolled worker');
            }
            return {
              ...runtime,
              responseId: context.lifecycle.runId,
              connection: context.connection,
            };
          };
        }
        await execute(envelope, { ...host, lifecycle, output });
      },
      signal,
    );
}
