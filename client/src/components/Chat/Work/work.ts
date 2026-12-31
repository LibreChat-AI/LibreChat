import { getToolCallIntent } from '@librechat/chat/react';
import { isPreviewedToolCallPart, parseUnifiedDiff } from '@librechat/chat/components';
import {
  Constants,
  ContentTypes,
  parseCommandOutput,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import {
  isError,
  isEmptySearch,
  readRecoveryEvent,
  collectRecoveredIds,
  isNotRun,
  settledStatus,
  parseJsonField,
  isAskUserQuestionPart,
  parseJsonFieldOccurrences,
  isAnsweredAskUserQuestionPart,
} from '@librechat/chat';
import type {
  TMessage,
  FullToolCall,
  PartMetadata,
  StoredContentPart,
} from 'librechat-data-provider';
import type { ParsedDiff, TextEditPreview } from '@librechat/chat/components';
import type { RecoveryEvent } from '@librechat/chat';

/** A call the server shortened, and where its stored content is. */
export type Preview = { part: ToolCallPart; index: number };

export type ChangeState = 'applied' | 'waiting' | 'failed';

/** One edit as the chat kept it: on a connected computer the replaced piece and the new one,
 *  in the sandbox the whole difference with its line numbers. */
export type Change = {
  id: string;
  messageId: string;
  path: string;
  title?: string;
  created: boolean;
  state: ChangeState;
  /** It failed, and a later try at the same file worked. */
  retried: boolean;
  parsed: ParsedDiff;
  /** How many places one edit replaced at once; null when several were replaced without a count. */
  places: number | null;
  /** Set while the chat holds only a shortened copy of the call. */
  preview?: Preview;
};

export type ChangedFile = {
  path: string;
  name: string;
  folder: string;
  created: boolean;
  changes: Change[];
  /** Absent when a change's lines were not counted, so a sum would be too low. */
  additions?: number;
  deletions?: number;
};

export type Command = {
  id: string;
  messageId: string;
  title: string;
  command: string;
  failed: boolean;
  recovered?: boolean;
  /** The call as it was stored, for the chat's own command row. */
  call: Pick<FullToolCall, 'args' | 'output' | 'stepId' | 'backgroundTask'> & PartMetadata;
  preview?: Preview;
};

export type Work = {
  files: ChangedFile[];
  /** Files with at least one edit that was applied. */
  edited: number;
  commands: Command[];
  /** What the agent is on: the last unfinished tool call's intent. */
  current?: string;
  /** A question the agent waits for an answer to. */
  asked: boolean;
  /** Helpers were sent off, whose own edits live in their threads. */
  helpers: boolean;
};

type ToolCallPart = Extract<StoredContentPart, { type: ContentTypes.TOOL_CALL }>;
type Call = FullToolCall & PartMetadata & { id: string; name: string };
type ToolCallArgs = string | Record<string, unknown> | undefined;

type ParsedChange = Omit<Change, 'messageId' | 'retried'>;
type ParsedCommand = Omit<Command, 'messageId'>;

type PartSnapshot = {
  raw: Call;
  args: ToolCallArgs;
  output: string | null | undefined;
  status: PartMetadata['runStepStatus'];
  cause: PartMetadata['cause'];
  decision: string | undefined;
  verdict: string | undefined;
  event: RecoveryEvent | null;
  change: ParsedChange | null;
  command: ParsedCommand | null;
  helper: boolean;
  intent: string | undefined;
};

type MessageScan = {
  workParts: StoredContentPart[];
  workSnaps: (PartSnapshot | null)[];
  changes: ParsedChange[];
  commands: ParsedCommand[];
  events: RecoveryEvent[];
  askParts: StoredContentPart[];
  helpers: boolean;
  hasToolCall: boolean;
  lastIntent: string | undefined;
};

type CachedMessageScan = {
  content: TMessage['content'];
  length: number;
  lastPart: StoredContentPart | undefined;
  scan: MessageScan;
};

const EDITS = new Set(['create_file', 'edit_file']);
const COMMANDS = new Set(['bash_tool']);
const PLACES = /replaced (\d+) locations/;
const UNIFIED_HUNK = /(?:^|\r?\n)@@\s/;
const REPLACE_ALL_JSON = /"replace_all"\s*:\s*true/;

const noWork: Work = { files: [], edited: 0, commands: [], asked: false, helpers: false };

/** Messages in React Query are replaced only when streamed deltas land, so unchanged history
 *  messages answer in O(1), and unchanged tool parts stay cached while trailing text streams. */
const messageScanCache = new WeakMap<TMessage, CachedMessageScan>();
const partScanCache = new WeakMap<StoredContentPart, PartSnapshot>();
let lastRead: { ids: string[]; scans: MessageScan[]; work: Work } | null = null;

function parseArgsObject(args: ToolCallArgs): Record<string, unknown> | undefined {
  if (typeof args === 'object' && args !== null) {
    return args;
  }
  if (typeof args !== 'string') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(args);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function coerceJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function readEditArgs(args: ToolCallArgs): TextEditPreview[] {
  const parsed = parseArgsObject(args);
  const edits = coerceJsonValue(parsed?.edits);
  if (Array.isArray(edits) && edits.length > 0) {
    const result: TextEditPreview[] = [];
    for (const edit of edits) {
      const coerced = coerceJsonValue(edit);
      if (typeof coerced !== 'object' || coerced === null || Array.isArray(coerced)) continue;
      const entry = coerced as Record<string, unknown>;
      const oldText = typeof entry.old_text === 'string' ? entry.old_text : '';
      const newText = typeof entry.new_text === 'string' ? entry.new_text : '';
      if (oldText || newText) result.push({ oldText, newText });
    }
    return result;
  }

  if (parsed) {
    const oldText = typeof parsed.old_text === 'string' ? parsed.old_text : '';
    const newText = typeof parsed.new_text === 'string' ? parsed.new_text : '';
    return oldText || newText ? [{ oldText, newText }] : [];
  }

  const oldTexts = parseJsonFieldOccurrences(args, 'old_text');
  const newTexts = parseJsonFieldOccurrences(args, 'new_text');
  const count = Math.max(oldTexts.length, newTexts.length);
  const result: TextEditPreview[] = [];
  for (let i = 0; i < count; i++) {
    const oldText = oldTexts[i] ?? '';
    const newText = newTexts[i] ?? '';
    if (oldText || newText) result.push({ oldText, newText });
  }
  return result;
}

function isReplaceAll(args: ToolCallArgs): boolean {
  if (typeof args === 'object' && args !== null) {
    return (args as Record<string, unknown>).replace_all === true;
  }
  if (typeof args !== 'string') return false;
  const parsed = parseArgsObject(args);
  if (parsed) return parsed.replace_all === true;
  return REPLACE_ALL_JSON.test(args);
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

/** A new file has no before: its lines are plain, not a wall of additions. */
function wholeFile(content: string): ParsedDiff {
  const lines = splitLines(content);
  return {
    lines: lines.map((text, index) => ({ type: 'context', text, newLine: index + 1 })),
    additions: lines.length,
    deletions: 0,
    hasLineNumbers: true,
  };
}

/** The edit's own two pieces, the lines they share left plain: only what differs is marked. */
function piece(oldText: string, newText: string): ParsedDiff {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  const most = Math.min(before.length, after.length);
  let head = 0;
  while (head < most && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < most - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const removed = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);
  const lines: ParsedDiff['lines'] = [];
  for (let i = 0; i < head; i++) lines.push({ type: 'context', text: before[i] });
  for (const text of removed) lines.push({ type: 'del', text });
  for (const text of added) lines.push({ type: 'add', text });
  for (let i = before.length - tail; i < before.length; i++) {
    lines.push({ type: 'context', text: before[i] });
  }
  return {
    lines,
    additions: added.length,
    deletions: removed.length,
    hasLineNumbers: false,
  };
}

function pieces(args: ToolCallArgs): ParsedDiff {
  const edits = readEditArgs(args);
  const lines: ParsedDiff['lines'] = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < edits.length; i++) {
    if (i > 0) lines.push({ type: 'hunk', text: '' });
    const part = piece(edits[i].oldText, edits[i].newText);
    for (const line of part.lines) lines.push(line);
    additions += part.additions;
    deletions += part.deletions;
  }
  return { lines, additions, deletions, hasLineNumbers: false };
}

/** Strips any leading tool summary before the unified diff header or first hunk so prose never
 *  leaks into the parsed diff as a phantom context line. */
function sliceUnifiedDiff(output: string): string {
  const normalized = output.replace(/\r\n/g, '\n');
  if (normalized.startsWith('--- ') || normalized.startsWith('@@ ')) {
    return normalized;
  }
  /** A removed line that starts with `-- ` looks like a header, but only after the first hunk. */
  const start = normalized.search(/\n(?:--- |@@ )/);
  return start >= 0 ? normalized.slice(start + 1) : normalized;
}

function readToolCall(part: StoredContentPart | undefined): { raw: Call; display: Call } | null {
  if (part?.type !== ContentTypes.TOOL_CALL) return null;
  const raw = part.tool_call;
  if (raw == null || !('name' in raw) || !raw.name || !raw.id) return null;
  const typed = raw as Call;
  const display = resolveDisplayToolCall(typed);
  if (!display.name || !display.id) return null;
  return { raw: typed, display };
}

function readChange(raw: Call, tool: Call): ParsedChange | null {
  const status = settledStatus(raw);
  if (status === 'cancelled' || isNotRun({ ...tool, runStepStatus: status })) {
    return null;
  }
  if (raw.skillLearning?.verdict === 'suggested') {
    return null;
  }
  const { args } = tool;
  const output = tool.output ?? '';
  const file = parseJsonField(args, 'path') || parseJsonField(args, 'file_path');
  if (!file) return null;
  /** The same path in another attached workspace is another file, and reads as one. */
  const workspace = parseJsonField(args, 'workspace');
  const path = workspace ? `${workspace}: ${file}` : file;
  let state: ChangeState = 'applied';
  if (status === 'failed' || (output !== '' && isError(output))) {
    state = 'failed';
  } else if (output === '' && status !== 'completed') {
    state = 'waiting';
  }
  const created = tool.name === 'create_file' && !output.startsWith('Updated ');
  const exact = UNIFIED_HUNK.test(output);
  let parsed: ParsedDiff;
  if (exact) {
    parsed = parseUnifiedDiff(sliceUnifiedDiff(output));
  } else if (tool.name === 'create_file') {
    parsed = wholeFile(parseJsonField(args, 'content'));
  } else {
    parsed = pieces(args);
  }
  const counted = PLACES.exec(output);
  let places: number | null = 1;
  if (counted) {
    places = Number(counted[1]);
  } else if (!exact && isReplaceAll(args)) {
    places = null;
  }
  return {
    id: raw.id,
    path,
    title: getToolCallIntent(args),
    created,
    state,
    parsed,
    places,
  };
}

function readCommand(raw: Call, tool: Call): ParsedCommand | null {
  const output = tool.output ?? '';
  const status = settledStatus(raw);
  if (
    (output === '' && status !== 'completed' && status !== 'failed') ||
    status === 'cancelled' ||
    isNotRun({ ...tool, runStepStatus: status })
  ) {
    return null;
  }
  const attached = raw.executor === 'attached_workspace';
  const result = attached ? parseCommandOutput(output) : null;
  const command = parseJsonField(tool.args, 'command');
  const failed =
    status === 'failed' ||
    isError(output) ||
    (result?.failed === true && !isEmptySearch(tool, output));
  return {
    id: raw.id,
    title: getToolCallIntent(tool.args) ?? command,
    command,
    failed,
    call: { ...raw, args: tool.args, output: tool.output },
  };
}

function sameToolSnapshot(part: StoredContentPart, snap: PartSnapshot | null): boolean {
  const raw =
    part.type === ContentTypes.TOOL_CALL ? (part.tool_call as Call | undefined) : undefined;
  if (snap == null) return readToolCall(part) == null;
  return (
    raw === snap.raw &&
    raw.args === snap.args &&
    raw.output === snap.output &&
    raw.runStepStatus === snap.status &&
    raw.cause === snap.cause &&
    raw.approval?.decision === snap.decision &&
    raw.skillLearning?.verdict === snap.verdict
  );
}

function scanToolPart(part: StoredContentPart): PartSnapshot | null {
  const cached = partScanCache.get(part);
  if (cached != null && sameToolSnapshot(part, cached)) {
    return cached;
  }
  const pair = readToolCall(part);
  if (pair == null) return null;
  const { raw, display } = pair;
  const status = settledStatus(raw);
  const settled =
    Boolean(display.output) ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    isNotRun({ ...display, runStepStatus: status });
  const snapshot: PartSnapshot = {
    raw,
    args: raw.args,
    output: raw.output,
    status: raw.runStepStatus,
    cause: raw.cause,
    decision: raw.approval?.decision,
    verdict: raw.skillLearning?.verdict,
    event: readRecoveryEvent(part),
    change: EDITS.has(display.name) ? readChange(raw, display) : null,
    command: COMMANDS.has(display.name) ? readCommand(raw, display) : null,
    helper: display.name === Constants.SUBAGENT,
    intent: settled ? undefined : getToolCallIntent(display.args),
  };
  partScanCache.set(part, snapshot);
  return snapshot;
}

function matchesWorkParts(content: TMessage['content'], prev: MessageScan): boolean {
  let index = 0;
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = content[i];
      if (part == null) continue;
      const isTool = part.type === ContentTypes.TOOL_CALL;
      if (!isTool && !isAskUserQuestionPart(part)) continue;
      if (index >= prev.workParts.length || prev.workParts[index] !== part) return false;
      if (isTool && !sameToolSnapshot(part, prev.workSnaps[index])) return false;
      index += 1;
    }
  }
  return index === prev.workParts.length;
}

function scanMessage(message: TMessage, prevScan?: MessageScan): MessageScan {
  const content = message.content;
  const length = Array.isArray(content) ? content.length : 0;
  const lastPart = length > 0 ? content![length - 1] : undefined;
  const cached = messageScanCache.get(message);
  if (
    cached != null &&
    cached.content === content &&
    cached.length === length &&
    cached.lastPart === lastPart
  ) {
    return cached.scan;
  }
  if (prevScan != null && matchesWorkParts(content, prevScan)) {
    messageScanCache.set(message, { content, length, lastPart, scan: prevScan });
    return prevScan;
  }

  const workParts: StoredContentPart[] = [];
  const workSnaps: (PartSnapshot | null)[] = [];
  const changes: ParsedChange[] = [];
  const commands: ParsedCommand[] = [];
  const events: RecoveryEvent[] = [];
  const askParts: StoredContentPart[] = [];
  let helpers = false;
  let hasToolCall = false;
  let lastIntent: string | undefined;

  if (Array.isArray(content)) {
    for (const [index, part] of content.entries()) {
      if (part == null) continue;
      const isAsk = isAskUserQuestionPart(part);
      const isTool = part.type === ContentTypes.TOOL_CALL;
      if (!isAsk && !isTool) continue;
      workParts.push(part);
      if (isAsk) {
        askParts.push(part);
      }
      if (!isTool) {
        workSnaps.push(null);
        continue;
      }
      const snap = scanToolPart(part);
      workSnaps.push(snap);
      if (snap == null) continue;
      hasToolCall = true;
      /** Calls that run side by side can finish in any order. */
      lastIntent = snap.intent ?? lastIntent;
      helpers ||= snap.helper;
      if (snap.event) events.push(snap.event);
      const preview = isPreviewedToolCallPart(part) ? { part, index } : undefined;
      if (snap.change) changes.push(preview ? { ...snap.change, preview } : snap.change);
      if (snap.command) commands.push(preview ? { ...snap.command, preview } : snap.command);
    }
  }

  const scan: MessageScan = {
    workParts,
    workSnaps,
    changes,
    commands,
    events,
    askParts,
    helpers,
    hasToolCall,
    lastIntent,
  };
  messageScanCache.set(message, { content, length, lastPart, scan });
  return scan;
}

/** The lines the applied changes added and removed, or nothing when one of them is not counted. */
export function countLines(
  changes: readonly Change[],
): Pick<ChangedFile, 'additions' | 'deletions'> {
  const made = changes.filter((change) => change.state === 'applied');
  const counted = made.every(
    ({ parsed, places, preview }) => !preview && (parsed.hasLineNumbers || places === 1),
  );
  if (made.length === 0 || !counted) return {};
  return {
    additions: made.reduce((sum, change) => sum + change.parsed.additions, 0),
    deletions: made.reduce((sum, change) => sum + change.parsed.deletions, 0),
  };
}

/** The change as its stored call says it, for one the chat holds only a shortened copy of. */
export function fullChange(change: Change, part: StoredContentPart): Change {
  const call = readToolCall(part);
  const read = call && readChange(call.raw, call.display);
  return { ...change, ...read, preview: undefined };
}

export function fullCommand(command: Command, part: StoredContentPart): Command {
  const call = readToolCall(part);
  const read = call && readCommand(call.raw, call.display);
  return { ...command, ...read, preview: undefined };
}

function group(changes: Change[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const change of changes) {
    const cut = Math.max(change.path.lastIndexOf('/'), change.path.lastIndexOf('\\'));
    let file = files.get(change.path);
    if (!file) {
      file = {
        path: change.path,
        name: change.path.slice(cut + 1),
        folder: cut < 0 ? '' : change.path.slice(0, cut),
        created: false,
        changes: [],
      };
      files.set(change.path, file);
    }
    file.changes.push(change);
    file.created ||= change.created && change.state === 'applied';
  }
  for (const file of files.values()) Object.assign(file, countLines(file.changes));
  return [...files.values()];
}

function* iterEvents(scans: MessageScan[]): Generator<RecoveryEvent> {
  // Providers can reuse a call id on the next turn. Keep successes on their own row.
  for (const [index, scan] of scans.entries()) {
    for (const event of scan.events) yield { ...event, id: `${index}:${event.id}` };
  }
}

/** What the agent did to files and which commands it ran, read from the replies themselves. */
export function readWork(messages: readonly TMessage[]): Work {
  if (messages.length === 0) {
    lastRead = null;
    return noWork;
  }
  const previous = lastRead;
  const sameShape = previous != null && previous.ids.length === messages.length;
  const scans: MessageScan[] = new Array(messages.length);
  let sameScans = sameShape;
  let changeCount = 0;
  let commandCount = 0;
  let current: string | undefined;
  let asked = false;
  let helpers = false;

  for (let i = 0; i < messages.length; i++) {
    const prevScan =
      sameShape && previous.ids[i] === messages[i].messageId ? previous.scans[i] : undefined;
    const scan = scanMessage(messages[i], prevScan);
    scans[i] = scan;
    if (sameScans && scan !== prevScan) sameScans = false;
    changeCount += scan.changes.length;
    commandCount += scan.commands.length;
    if (scan.hasToolCall) current = scan.lastIntent;
    helpers ||= scan.helpers;
    if (!asked && scan.askParts.length > 0) {
      asked = scan.askParts.some((part) => !isAnsweredAskUserQuestionPart(part));
    }
  }

  if (changeCount === 0 && commandCount === 0 && current == null && !asked && !helpers) {
    lastRead = null;
    return noWork;
  }

  if (sameScans && previous != null && previous.work.asked === asked) {
    return previous.work;
  }

  const recovered = changeCount + commandCount > 0 ? collectRecoveredIds(iterEvents(scans)) : null;
  const changes: Change[] = [];
  const commands: Command[] = [];
  for (let i = 0; i < messages.length; i++) {
    const messageId = messages[i].messageId;
    const scan = scans[i];
    for (const change of scan.changes) {
      changes.push({
        ...change,
        messageId,
        retried: recovered?.has(`${i}:${change.id}`) === true,
      });
    }
    for (const command of scan.commands) {
      commands.push({
        ...command,
        messageId,
        recovered: recovered?.has(`${i}:${command.id}`) === true,
      });
    }
  }

  const files = group(changes);
  const work: Work = {
    files,
    edited: files.filter((file) => file.changes.some((change) => change.state === 'applied'))
      .length,
    commands,
    current,
    asked,
    helpers,
  };
  lastRead = {
    ids: messages.map((message) => message.messageId),
    scans,
    work,
  };
  return work;
}

/** The replies of the branch that ends at `tailId`, oldest first. */
export function branchReplies(messages: readonly TMessage[], tailId: string): TMessage[] {
  if (messages.length === 0 || !tailId) return [];
  const byId = new Map<string, TMessage>();
  for (const message of messages) {
    byId.set(message.messageId, message);
  }
  const seen = new Set<string>();
  const replies: TMessage[] = [];
  let message = byId.get(tailId);
  while (message != null && !seen.has(message.messageId)) {
    seen.add(message.messageId);
    if (!message.isCreatedByUser) replies.push(message);
    message = message.parentMessageId == null ? undefined : byId.get(message.parentMessageId);
  }
  replies.reverse();
  return replies;
}
