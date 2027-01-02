import {
  skillEditTitle,
  skillChangeTitle,
  readScheduleReason,
  readSubscribeReason,
  SCHEDULE_APPROVAL_REASON,
  HOOK_FAILURE_APPROVAL_REASON,
  SUBSCRIPTION_APPROVAL_REASON,
} from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import type { SubscribeRequest } from './subscribe';
import type { ScheduleRequest } from './schedule';
import { readSubscribeRequest } from './subscribe';
import { readScheduleRequest } from './schedule';

const MAX_PREVIEW_CHARS = 16 * 1024;
const MAX_PREVIEW_LINES = 200;
const MAX_BATCH_PREVIEW_CHARS = 64 * 1024;
const MAX_TARGET_CHARS = 1024;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_NAME_CHARS = 256;
/** Mirrors `SKILL_FILE_PREFIX` in `@librechat/api`. */
const SKILL_FILE_PREFIX = 'skills/';

export interface ApprovalPreview {
  kind: 'command' | 'create' | 'edit' | 'schedule' | 'subscribe' | 'generic';
  toolName: string;
  description?: string;
  target?: string;
  workspace?: string;
  /** Where a command starts, when the call names a folder instead of the workspace root. */
  folder?: string;
  /** Set when a create or edit writes a file of this skill; `body` is then a diff of the change. */
  skill?: string;
  /** When and where a proposed schedule runs; `target` is its name and `body` its prompt. */
  schedule?: ScheduleRequest;
  /** Days after which the server ends the proposed schedule, where the call itself names no end. */
  days?: number;
  /** What a chat would follow; `target` names it and `body` is what the agent is to do. */
  subscribe?: SubscribeRequest;
  /** The agent a proposed schedule or subscription runs. */
  agent?: string;
  body: string;
  truncated: boolean;
  /** The characters in the call that a reader cannot see, where it has any. */
  hidden?: string[];
}

/* eslint-disable no-control-regex -- reviewing hidden controls requires matching the C0 ranges */
/** What a reader cannot see: controls, a carriage return that ends no line, everything drawn with no
 *  width, and what turns the direction of the text around it. An emoji is matched first, as a whole,
 *  since such characters hold its parts together. */
const HIDDEN_CHARACTERS =
  /\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*)*|([\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f\ufff9-\ufffb]|\r(?!\n)|\p{Default_Ignorable_Code_Point})/gu;
/* eslint-enable no-control-regex */

const codeOf = (character: string): string =>
  (character.codePointAt(0) ?? 0).toString(16).padStart(4, '0');

/** The characters of a text that a reader cannot see, each named once. */
export function hiddenCharacters(value: string): string[] {
  const names = new Set<string>();
  for (const [, hidden] of value.matchAll(HIDDEN_CHARACTERS)) {
    if (hidden != null) names.add(`U+${codeOf(hidden).toUpperCase()}`);
  }
  return [...names];
}

type ApprovalDescriptionKey =
  | 'com_ui_approval_schedule_owner'
  | 'com_ui_approval_subscription_owner'
  | 'com_ui_approval_hook_failed';

/** Explanations the server sends as a code, keyed to the copy that says each in the reader's
 *  language. Any other description is the tool's own wording and is shown as sent. */
const DESCRIPTION_KEYS = new Map<string, ApprovalDescriptionKey>([
  [SCHEDULE_APPROVAL_REASON, 'com_ui_approval_schedule_owner'],
  [SUBSCRIPTION_APPROVAL_REASON, 'com_ui_approval_subscription_owner'],
  [HOOK_FAILURE_APPROVAL_REASON, 'com_ui_approval_hook_failed'],
]);

/** The translation key for a coded approval description, or `undefined` for one shown as sent. */
export function approvalDescriptionKey(
  description: string | undefined,
): ApprovalDescriptionKey | undefined {
  return description == null ? undefined : DESCRIPTION_KEYS.get(description);
}

/** Writes out what a reader could not see. */
export function revealHidden(value: string): string {
  return value.replace(HIDDEN_CHARACTERS, (match, hidden: string | undefined) => {
    if (hidden == null) return match;
    const code = codeOf(hidden);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code}`;
  });
}

/** What a heading reveals as well: the whitespace a text may keep. */
const LINE_CHARACTERS = /[\t\n\r]/g;

export function boundApprovalLabel(
  value: string,
  maxChars: number,
): { label: string; truncated: boolean } {
  const revealed = revealHidden(value).replace(
    LINE_CHARACTERS,
    (character) => `\\u${codeOf(character)}`,
  );
  return {
    label: revealed.slice(0, maxChars),
    truncated: revealed.length > maxChars,
  };
}

function boundPreview(
  value: string,
  maxChars = MAX_PREVIEW_CHARS,
): { body: string; truncated: boolean } {
  const lines = value.split('\n');
  const isLong = Number.isFinite(maxChars) && lines.length > MAX_PREVIEW_LINES;
  const lineBounded = isLong ? lines.slice(0, MAX_PREVIEW_LINES) : lines;
  const rawBody = lineBounded.join('\n');
  let body = revealHidden(rawBody);
  const truncatedByLines = lineBounded.length < lines.length;
  const truncatedByChars = body.length > maxChars;
  if (truncatedByChars) {
    body = body.slice(0, maxChars);
  }
  return {
    body,
    truncated: truncatedByLines || truncatedByChars,
  };
}

function parseArguments(
  args: Agents.ToolApprovalRequest['arguments'],
): Record<string, unknown> | undefined {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    return args;
  }
  if (typeof args !== 'string') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringField(args: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
}

function stringifyArguments(args: unknown): string {
  if (typeof args === 'string') {
    return args;
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/** The skill a `skills/{name}/...` path belongs to. */
function skillOf(path: string | undefined): string | undefined {
  if (path == null || !path.startsWith(SKILL_FILE_PREFIX)) {
    return undefined;
  }
  return path.slice(SKILL_FILE_PREFIX.length).split('/')[0] || undefined;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** One side of a change as diff rows: an empty side has none, and a trailing newline ends a row. */
const rows = (text: string, marker: '+' | '-'): string[] =>
  text
    ? text
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => `${marker}${line}`)
    : [];

/** A bare `@@` opens each change and every row keeps its marker, so no line of the file can be
 *  read as a header, whatever it says. */
const hunk = (removed: string, added: string): string =>
  ['@@', ...rows(removed, '-'), ...rows(added, '+')].join('\n');

/** The change a create or an edit proposes, as diff text, or `undefined` when its arguments name
 *  none, a create overwrites a file, or one of its edits replaces every match. An edit reads the
 *  way the tool reads it: `edits` (which models may send as JSON text) or a single `old_text` and
 *  `new_text`. */
function changeDiff(
  kind: ApprovalPreview['kind'],
  args: Record<string, unknown>,
): { body: string; title?: string } | undefined {
  let title = skillEditTitle(args.title);
  if (kind === 'create') {
    if (args.overwrite === true) {
      return undefined;
    }
    const content = stringField(args, 'content');
    return content ? { body: hunk('', content), title } : undefined;
  }
  const list = 'edits' in args ? jsonValue(args.edits) : [args];
  if (!Array.isArray(list)) {
    return undefined;
  }
  const hunks: string[] = [];
  for (const item of list) {
    const edit = jsonValue(item);
    if (typeof edit !== 'object' || edit === null) {
      continue;
    }
    const {
      old_text: removed,
      new_text: added,
      replace_all: all,
    } = edit as Record<string, unknown>;
    /** A diff of one match would understate an edit that replaces every match, so that edit keeps
     *  the argument preview, which shows the flag. */
    if (all === true) {
      return undefined;
    }
    if (typeof removed === 'string' && typeof added === 'string' && (removed || added)) {
      /** Rows drop a final newline, so an edit that only adds or removes one would read as no
       *  change; it keeps the argument preview, where the newline shows. */
      if (removed !== added && removed.replace(/\n$/, '') === added.replace(/\n$/, '')) {
        return undefined;
      }
      title ??= skillChangeTitle(removed, added);
      hunks.push(hunk(removed, added));
    }
  }
  return hunks.length > 0 ? { body: hunks.join('\n'), title } : undefined;
}

/** Build a bounded, inert preview from the exact effective arguments in the interrupt. Without a
 *  limit (`Infinity`) nothing of it is cut. */
export function buildApprovalPreview(
  request: Agents.ToolApprovalRequest,
  maxChars: number = MAX_PREVIEW_CHARS,
): ApprovalPreview {
  const parsed = parseArguments(request.arguments);
  let kind: ApprovalPreview['kind'] = 'generic';
  let target: string | undefined;
  let folder = '';
  let rawBody = stringifyArguments(request.arguments);

  if (
    request.source === 'librechat_code' &&
    request.name === 'bash_tool' &&
    parsed &&
    parsed.environmentAction === undefined
  ) {
    kind = 'command';
    folder = stringField(parsed, 'cwd');
    rawBody = stringField(parsed, 'command');
  } else if (request.source === 'librechat_code' && request.name === 'create_file' && parsed) {
    kind = 'create';
    target = stringField(parsed, 'path', 'file_path') || undefined;
    /** Contents alone would read as a new file, so an overwrite shows its arguments and flag. */
    rawBody =
      (parsed.overwrite !== true && stringField(parsed, 'content')) ||
      stringifyArguments(request.arguments);
  } else if (request.source === 'librechat_code' && request.name === 'edit_file' && parsed) {
    kind = 'edit';
    target = stringField(parsed, 'path', 'file_path') || undefined;
    rawBody = stringifyArguments(parsed.edits ?? parsed);
  }

  const schedule = readScheduleRequest(request.name, parsed);
  if (schedule != null) {
    kind = 'schedule';
    target = schedule.name;
    rawBody = schedule.prompt;
  }
  const subscribe = readSubscribeRequest(request.name, parsed);
  if (subscribe != null) {
    kind = 'subscribe';
    target = subscribe.item;
    rawBody = subscribe.instructions ?? '';
  }
  const automation = schedule ?? subscribe;
  if (automation?.needs?.why != null) {
    automation.needs.why = revealHidden(automation.needs.why);
  }

  /** A write to a skill's files reads as a change to that skill, in the diff the tool call shows. */
  const diff = skillOf(target) != null && parsed != null ? changeDiff(kind, parsed) : undefined;
  if (diff != null) {
    rawBody = diff.body;
  }

  /** A prompt runs later with nobody watching, so it is never cut; its length has a limit. */
  const limit = (most: number) => (maxChars === Infinity ? Infinity : most);
  const totalBudget = automation != null ? limit(MAX_PREVIEW_CHARS) : Math.max(0, maxChars);
  const workspace = request.source === 'librechat_code' ? stringField(parsed, 'workspace') : '';
  const boundedToolName = boundApprovalLabel(
    request.name,
    Math.min(limit(MAX_TOOL_NAME_CHARS), totalBudget),
  );
  let remainingBudget = Math.max(0, totalBudget - boundedToolName.label.length);
  const boundedWorkspace = workspace
    ? boundApprovalLabel(workspace, Math.min(limit(MAX_TARGET_CHARS), remainingBudget))
    : undefined;
  remainingBudget = Math.max(0, remainingBudget - (boundedWorkspace?.label.length ?? 0));
  const boundedFolder = folder
    ? boundApprovalLabel(folder, Math.min(limit(MAX_TARGET_CHARS), remainingBudget))
    : undefined;
  remainingBudget = Math.max(0, remainingBudget - (boundedFolder?.label.length ?? 0));
  const description = diff == null ? request.description : diff.title;
  const boundedDescription =
    description == null
      ? undefined
      : boundApprovalLabel(description, Math.min(limit(MAX_DESCRIPTION_CHARS), remainingBudget));
  remainingBudget = Math.max(0, remainingBudget - (boundedDescription?.label.length ?? 0));
  const boundedTarget =
    target == null
      ? undefined
      : boundApprovalLabel(target, Math.min(limit(MAX_TARGET_CHARS), remainingBudget));
  remainingBudget = Math.max(0, remainingBudget - (boundedTarget?.label.length ?? 0));
  const boundedBody =
    automation != null
      ? { body: revealHidden(rawBody), truncated: false }
      : boundPreview(rawBody, remainingBudget);
  const reason = schedule != null ? readScheduleReason(boundedDescription?.label) : undefined;
  const follow = subscribe && readSubscribeReason(boundedDescription?.label);
  const agent = follow?.agent ?? reason?.agent;
  if (subscribe && follow?.terms) Object.assign(subscribe, follow.terms);
  if (schedule && reason) {
    const { days, agentId, allTools } = reason;
    Object.assign(schedule, { days, agentId, allTools });
  }
  /** From the bounded label, so the name is shown with its controls revealed like the path. */
  const skill = diff != null ? skillOf(boundedTarget?.label) : undefined;
  const hidden = hiddenCharacters([rawBody, target, workspace, folder, request.name].join('\n'));
  return {
    kind,
    toolName: boundedToolName.label,
    description: agent == null ? boundedDescription?.label : undefined,
    target: boundedTarget?.label,
    ...(boundedWorkspace?.label && { workspace: boundedWorkspace.label }),
    ...(boundedFolder?.label && { folder: boundedFolder.label }),
    ...(skill != null && { skill }),
    ...(schedule != null && { schedule }),
    ...(reason?.days != null && { days: reason.days }),
    ...(subscribe != null && { subscribe }),
    ...(agent != null && { agent }),
    ...(hidden.length > 0 && { hidden }),
    body: boundedBody.body,
    truncated:
      boundedBody.truncated ||
      boundedTarget?.truncated === true ||
      boundedWorkspace?.truncated === true ||
      boundedFolder?.truncated === true ||
      boundedDescription?.truncated === true ||
      boundedToolName.truncated,
  };
}

/** Keep a large approval batch from multiplying per-action preview work in the composer. `whole`
 *  cuts nothing, for a view in which one press decides on what it shows. */
export function buildApprovalPreviews(
  requests: Agents.ToolApprovalRequest[],
  whole = false,
): ApprovalPreview[] {
  if (whole) return requests.map((request) => buildApprovalPreview(request, Infinity));
  let remainingChars = MAX_BATCH_PREVIEW_CHARS;
  return requests.map((request) => {
    const preview = buildApprovalPreview(request, Math.min(MAX_PREVIEW_CHARS, remainingChars));
    if (preview.schedule != null || preview.subscribe != null) return preview;
    remainingChars = Math.max(
      0,
      remainingChars -
        preview.body.length -
        preview.toolName.length -
        (preview.description?.length ?? 0) -
        (preview.workspace?.length ?? 0) -
        (preview.folder?.length ?? 0) -
        (preview.target?.length ?? 0),
    );
    return preview;
  });
}
