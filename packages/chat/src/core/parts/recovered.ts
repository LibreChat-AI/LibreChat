import { ContentTypes, parseCommandOutput, resolveDisplayToolCall } from 'librechat-data-provider';
import type { Agents, PartMetadata, StoredContentPart } from 'librechat-data-provider';
import { isNotRun, settledStatus } from './outcome';
import { parseJsonField } from './parseJsonField';
import { parseBackgroundHandle } from './handle';
import { isError } from './output';

export type RecoveryCall = Agents.ToolCall &
  PartMetadata & {
    id?: string;
    name?: string;
    args?: string | Record<string, unknown>;
    output?: string | null;
    skillLearning?: { verdict?: string };
  };

export type RecoveryEvent = {
  id: string;
  key: string | null;
  quiet: boolean;
  failed: boolean;
};

const EDITS = new Set(['create_file', 'edit_file']);
const NOTHING = /^\s*(?:\[starting directory[^\n]*\r?\n)?Command completed with no output\./;

/** A search that finds nothing exits with 1 and prints no output, which is no failure to a person. */
export function isQuietExit(output: string): boolean {
  if (!NOTHING.test(output)) return false;
  const parsed = parseCommandOutput(output);
  return parsed?.exitCode === 1 && parsed.signal == null && !parsed.timedOut && !parsed.outOfMemory;
}

// Exit 1 has this meaning only for a search, not an arbitrary shell command.
export function isEmptySearch(call: Pick<RecoveryCall, 'name' | 'args'>, output: string): boolean {
  if (call.name !== 'bash_tool' || !isQuietExit(output)) return false;
  const command = parseJsonField(call.args, 'command').trim();
  return /^(?:rg|grep|git\s+grep)\s/.test(command) && !/[;&|\n]/.test(command);
}

/** What a call worked on and where, so a later call can be read as the same thing tried again. */
export function recoveryTarget(call: Pick<RecoveryCall, 'name' | 'args'>): string | null {
  const name = call.name ?? '';
  const workspace = parseJsonField(call.args, 'workspace');
  if (EDITS.has(name)) {
    const path = parseJsonField(call.args, 'path') || parseJsonField(call.args, 'file_path');
    return path ? JSON.stringify(['file', workspace, path]) : null;
  }
  const command = name === 'bash_tool' ? parseJsonField(call.args, 'command') : '';
  return command
    ? JSON.stringify(['command', workspace, parseJsonField(call.args, 'cwd'), command])
    : null;
}

/** Evaluates one finished tool call for recovery tracking, ignoring declined or cancelled calls. */
export function readRecoveryEvent(part: StoredContentPart | undefined): RecoveryEvent | null {
  if (part?.type !== ContentTypes.TOOL_CALL) return null;
  const raw = part[ContentTypes.TOOL_CALL] as RecoveryCall | undefined;
  if (raw?.id == null) return null;
  if (raw.skillLearning?.verdict === 'suggested') return null;
  const call = resolveDisplayToolCall(raw);
  const status = settledStatus(raw);
  if (!raw.output && status !== 'completed' && status !== 'failed') return null;
  if (status === 'cancelled' || isNotRun({ ...call, runStepStatus: status })) {
    return null;
  }
  const output = call.output ?? '';
  if (call.name === 'bash_tool' && parseBackgroundHandle(output) != null) {
    return null;
  }
  const attached = raw.executor === 'attached_workspace';
  const quiet = attached && status !== 'failed' && isEmptySearch(call, output);
  if (quiet) {
    return { id: raw.id, key: null, quiet: true, failed: false };
  }
  const key = recoveryTarget(call);
  if (key == null) return null;
  const failed =
    status === 'failed' ||
    isError(output) ||
    (attached && parseCommandOutput(output)?.failed === true);
  return { id: raw.id, key, quiet: false, failed };
}

/**
 * Resolves which failed calls need nobody any more from a sequence of recovery events:
 * quiet exits with no output, or failed tries followed by a succeeded try on the exact same
 * file or exact same command. Everything else stays failed.
 */
export function collectRecoveredIds(events: Iterable<RecoveryEvent>): Set<string> {
  const open = new Map<string, string[]>();
  const recovered = new Set<string>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id)) ambiguous.add(event.id);
    seen.add(event.id);
    if (event.quiet) {
      recovered.add(event.id);
      continue;
    }
    if (event.key == null) continue;
    if (event.failed) {
      const list = open.get(event.key);
      if (list) list.push(event.id);
      else open.set(event.key, [event.id]);
      continue;
    }
    const prior = open.get(event.key);
    if (prior) {
      for (const id of prior) recovered.add(id);
      open.delete(event.key);
    }
  }
  for (const id of ambiguous) recovered.delete(id);
  return recovered;
}

/**
 * Which failed calls need nobody any more: the next try at the same file or the same command
 * worked, or the command finished with a quiet exit code 1. Everything else stays a failure.
 */
export function recoveredCalls(parts: readonly (StoredContentPart | undefined)[]): Set<string> {
  const events: RecoveryEvent[] = [];
  for (const part of parts) {
    const event = readRecoveryEvent(part);
    if (event) events.push(event);
  }
  return collectRecoveredIds(events);
}
