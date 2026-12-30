import type { EventHandler, HookRegistry } from '@librechat/agents';
import type { KeptCallFlows } from '~/mcp/kept';
import { dropKeptCall } from '~/mcp/kept';

const bound = new WeakMap<EventHandler, KeptCallFlows>();

/** Lets the run find where the processes meet about the calls that its tool handler keeps open. */
export function bindKeptCalls(handler: EventHandler, flows: KeptCallFlows | undefined): void {
  if (flows) bound.set(handler, flows);
}

/**
 * Ends the call of an MCP server that waits for an answer, when a rule of the run refuses the call
 * after the person has answered: the answer goes no further, so nothing else would end it.
 * Called once every rule of the run is registered.
 */
export function endRefusedCalls(
  registry: HookRegistry | undefined,
  handler: EventHandler | undefined,
): void {
  if (!registry?.hasHookFor('PreToolUse')) return;
  const flows = handler && bound.get(handler);
  registry.register('PermissionDenied', {
    internal: true,
    hooks: [
      ({ inputState }) => {
        dropKeptCall(inputState, flows, 'because a rule refused it');
        return {};
      },
    ],
  });
}
