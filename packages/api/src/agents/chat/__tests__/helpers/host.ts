import type { ChatRunFileBindings } from '~/agents/files/binding';
import type { RunFileSession } from '~/agents/files/session';
import type { ChatToolContext } from '../../tools';
import { SubagentThreadTaskStore } from '~/agents/subagentThreads';

/** A thread store whose storage is never reached. */
export function makeStore(): SubagentThreadTaskStore {
  return new SubagentThreadTaskStore({
    acquireSubagentThreadLease: jest.fn(),
    claimSubagentTaskResult: jest.fn(),
    countActiveSubagentThreadLeases: jest.fn(),
    deleteConvos: jest.fn(),
    deleteMessages: jest.fn(),
    getConvo: jest.fn(),
    getSubagentTaskControlReplay: jest.fn(),
    getMessages: jest.fn(),
    listActiveSubagentThreadLeases: jest.fn(),
    recordSubagentTaskControlReceipt: jest.fn(),
    releaseSubagentThreadLease: jest.fn(),
    reserveSubagentThread: jest.fn(),
    renewSubagentThreadLease: jest.fn(),
    saveConvo: jest.fn(),
    saveMessage: jest.fn(),
  });
}

function makeSession(): RunFileSession {
  return {
    activate: jest.fn(),
    prepare: jest.fn(),
    complete: jest.fn(),
    list: jest.fn(),
    capture: jest.fn(),
    withCodeExecution: (_agentId, _context, _signal, execute) => execute(),
    publish: jest.fn(),
    prepareTools: jest.fn(),
    actorFor: jest.fn(),
    close: jest.fn(),
    isActive: () => false,
  };
}

export function makeRunFiles(contexts: Map<string, ChatToolContext>) {
  const wrapped = jest.fn(async () => undefined);
  const deliverToolEnd = jest.fn<
    ReturnType<ChatRunFileBindings['deliverToolEnd']>,
    Parameters<ChatRunFileBindings['deliverToolEnd']>
  >(async () => undefined);
  const wrapProvision = jest.fn<
    ReturnType<ChatRunFileBindings['wrapProvision']>,
    Parameters<ChatRunFileBindings['wrapProvision']>
  >(() => wrapped);
  const bindings: ChatRunFileBindings = {
    session: makeSession(),
    getContext: (agentId) => contexts.get(agentId),
    provision: jest.fn(),
    provisionPrepared: jest.fn(),
    deliverToolEnd,
    getCodeExecutionContext: () => undefined,
    wrapProvision,
    wrapToolEnd: (fallback) => fallback,
  };
  return { bindings, wrapped, deliverToolEnd, wrapProvision };
}
