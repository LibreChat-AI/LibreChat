import type { PtcToolCallEvent } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import type { EventApplierEffect } from '../../core/apply';
import type { PtcTrace } from '../../core';
import { ptcTraceByToolCallId, EMPTY_PTC_TRACE, PTC_TRACE_MAX_ENTRIES, ptcTraceKey } from './ptc';
import { sandboxStartingByToolCallId } from './sandbox';
import { createProgressWriter } from './progress';

/** Writes what the running tools of one stream report beside the messages, for their cards. */
export type ToolWriter = {
  /** Takes the effects that are about a running tool and leaves every other one alone. */
  apply: (effect: EventApplierEffect) => void;
  /**
   * The stream ended, whether or not its calls did. What the calls of a program were stays: they
   * are not saved with the message, and its card can be opened later.
   */
  reset: () => void;
  /**
   * The stream was joined again. A call of a program that ended meanwhile is never reported, so
   * one still running is marked `interrupted`. It is not removed: if it goes on, its own end
   * updates the row, and an end without a row is dropped.
   */
  prune: () => void;
  /** Nobody shows the conversation any more: releases the calls of its programs. */
  release: () => void;
};

/**
 * Adds one report to the calls of a program: `running` appends a row, and the end of the call
 * updates that row in place. The order is the one the program made its calls in.
 */
function traceCall(previous: PtcTrace, event: PtcToolCallEvent, callId: string): PtcTrace {
  const { name, status, args, error, refused, durationMs } = event;
  const entry = {
    callId,
    name,
    status,
    ...(args ? { args } : {}),
    ...(error ? { error } : {}),
    ...(refused ? { refused } : {}),
    ...(durationMs != null ? { durationMs } : {}),
  };
  const index = previous.entries.findIndex((row) => row.callId === callId);
  if (index !== -1) {
    const entries = [...previous.entries];
    entries[index] = { ...previous.entries[index], ...entry };
    return { entries, dropped: previous.dropped };
  }
  /** Its row was dropped by the cap, or never came. It must not reappear at the end. */
  if (status !== 'running') return previous;
  const entries = [...previous.entries, entry];
  const overflow = Math.max(0, entries.length - PTC_TRACE_MAX_ENTRIES);
  return { entries: entries.slice(overflow), dropped: previous.dropped + overflow };
}

const interrupt = (previous: PtcTrace): PtcTrace =>
  previous.entries.some(({ status }) => status === 'running')
    ? {
        ...previous,
        entries: previous.entries.map((entry) =>
          entry.status === 'running' ? { ...entry, status: 'interrupted' as const } : entry,
        ),
      }
    : previous;

export function createToolWriter(store: ReturnType<typeof useStore>): ToolWriter {
  const progress = createProgressWriter(store);
  /** The calls whose sandbox starts, and the programs with a trace, so both can be released. */
  const starting = new Set<string>();
  const programs = new Set<string>();

  const settle = (toolCallId?: string | null): void => {
    if (toolCallId && starting.delete(toolCallId)) {
      store.set(sandboxStartingByToolCallId(toolCallId), false);
    }
  };

  return {
    apply: (effect) => {
      progress.apply(effect);
      if (effect.type === 'sandbox-starting') {
        starting.add(effect.toolCallId);
        store.set(sandboxStartingByToolCallId(effect.toolCallId), true);
      } else if (effect.type === 'sandbox-settled') {
        settle(effect.toolCallId);
      } else if (effect.type === 'ptc') {
        const { event, parentMessageId } = effect;
        const { tool_call_id, call_id } = event;
        /** Providers use the ids of calls again, so a call without its message has no place. */
        if (!tool_call_id || !call_id || !parentMessageId) return;
        const key = ptcTraceKey(parentMessageId, tool_call_id);
        programs.add(key);
        store.set(ptcTraceByToolCallId(key), (previous) => traceCall(previous, event, call_id));
      }
    },
    reset: () => {
      /** A later call may have the same id and must not inherit "starting". */
      [...starting].forEach(settle);
      progress.reset();
    },
    prune: () => programs.forEach((key) => store.set(ptcTraceByToolCallId(key), interrupt)),
    release: () => {
      programs.forEach((key) => {
        store.set(ptcTraceByToolCallId(key), EMPTY_PTC_TRACE);
        ptcTraceByToolCallId.remove(key);
      });
      programs.clear();
    },
  };
}
