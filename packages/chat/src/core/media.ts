import { imageExtRegex, isAppPagePath } from 'librechat-data-provider';
import type { TAttachment, TMessage, UIResource } from 'librechat-data-provider';
import { attachmentIdentity, attachmentFileKey } from './attachments';
import { addResources } from './apps';

/** Sources the browser already resolves on its own. */
const ABSOLUTE_SOURCE_PATTERN = /^(?:[a-z][a-z\d+\-.]*:|\/\/)/i;

/** Other `/api/` paths can belong to a different app, but still name an explicit address. */
const FILE_PATH_PATTERN = /^\/(?:images|api\/(?:files|share|skills|projects|artifacts))\//i;
const ADDRESSED_PATH_PATTERN = /^\/(?:images|api)\//i;

/** Only owner-scoped local image paths may carry host authentication headers. */
export function isLocalImagePath(path: string): boolean {
  const filename = /^\/images\/[a-f0-9]{24}\/([^/?#\\]+)(?:\?[^#]*)?$/i.exec(path)?.[1];
  if (!filename || /[\r\n\t]/.test(path)) return false;
  try {
    const name = decodeURIComponent(filename);
    return name !== '.' && name !== '..' && !name.includes('\0') && !/[/\\]/.test(name);
  } catch {
    return false;
  }
}

/** Shared instance so the overwhelmingly common "no attachments" turn keeps a
 *  referentially stable map, and every consumer memoized on it stays put. */
const EMPTY_ATTACHMENTS_BY_NAME: ReadonlyMap<string, TAttachment> = new Map<string, TAttachment>();

/**
 * Lookup key for a filename: the final path segment, lowercased. The backend
 * stores filenames as forward-slash paths regardless of host OS, so the last
 * segment is all a markdown reference and an attachment need to agree on.
 */
function mediaNameKey(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return '';
  }
  const slash = trimmed.lastIndexOf('/');
  return (slash < 0 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
}

/**
 * Identity for deciding whether two records render as the SAME artifact, which
 * is `attachmentIdentity` plus the host run step.
 *
 * The extra dimension is the difference between merging and rendering. The
 * merge in `useAttachments` reconciles DB rows against live SSE records, whose
 * `stepId` may not have arrived yet, so it matches wildcard-tolerantly and
 * must not split on a field one side can lack. A rendered row has no such
 * excuse: `filterAttachmentsForPart` deliberately routes records to their
 * owning part BY run step, so two executions that reuse a provider tool-call
 * id and claim the same `file_id` are two artifacts. Collapsing them would
 * drop one from the media row, which — once the fold hides the parts' own
 * copies — is the only place it appears.
 *
 * A record with no `stepId` keeps the plain identity, so a legacy row never
 * splits away from itself.
 */
export function attachmentRenderKey(attachment: TAttachment): string | undefined {
  const identity = attachmentIdentity(attachment);
  if (identity == null) {
    return undefined;
  }
  const { stepId } = attachment as { stepId?: string };
  return stepId == null ? identity : `${identity}::step:${stepId}`;
}

/**
 * Indexes a turn's attachments by the filename a markdown image would name
 * them with.
 *
 * A basename naming more than one STORED FILE is ambiguous and is dropped.
 * Nothing in `![...](output.png)` says which one the author meant, and picking
 * either renders one file under the other's caption — the only outcome worse
 * than not rendering. Dropping the name costs little: the reference renders as
 * it does today, and the media row, which never lost either file, is where
 * both stay visible.
 *
 * Only files an `<img>` can display are indexed — an image extension and a
 * fetchable path. Deliberately NOT `isImageAttachment`, which additionally
 * demands width and height: those exist so `<Image>` can reserve layout space,
 * and a markdown `<img>` needs neither. Requiring them would drop the
 * download-fallback an oversized output produces, which carries an image name
 * and a working URL and displays perfectly well.
 *
 * Identity is the stored file (`file_id ?? filepath`), not the call that
 * emitted it. One file surfacing under two calls — inherited across steps, or
 * a regeneration that updated the record in place — is one file and still
 * resolves. Two different files are ambiguous no matter who wrote them: an
 * earlier version read a same-author collision as supersession and let the
 * later file win, but a regeneration and two sibling calls that both wrote
 * `output.png` are indistinguishable from the metadata, so that guess could
 * only ever have been right by luck.
 */
export function buildAttachmentsByName(
  attachments: ReadonlyArray<TAttachment> | undefined,
): ReadonlyMap<string, TAttachment> {
  return indexByName(attachments, (attachment) => imageExtRegex.test(attachment.filename ?? ''));
}

/**
 * Same index and ambiguity rule as `buildAttachmentsByName`, for every
 * attachment with a fetchable path whatever its extension. A markdown link
 * names a `.pptx` the way an image names a `.png`; the image map cannot hold
 * it because `<img>` cannot display it.
 *
 * Unlike the image map, an ambiguous name stays here with an `undefined` value,
 * so a caller can tell "this turn names the file ambiguously" from "this turn
 * does not name it" and never lets a wider lookup answer the former.
 */
export function buildFilesByName(
  attachments: ReadonlyArray<TAttachment> | undefined,
): ReadonlyMap<string, TAttachment | undefined> {
  return indexByName(attachments, () => true, true);
}

export type ConversationFilesIndex = {
  /** Conversation-wide fallback map (newest message wins), used when no parent chain is present. */
  byName: ReadonlyMap<string, TAttachment>;
  /** Parent message id for each message carrying a parent link, for walking active ancestry. */
  parentById: ReadonlyMap<string, string>;
  /** Per-message file maps (only for messages carrying file attachments). */
  filesByMessageId: ReadonlyMap<string, ReadonlyMap<string, TAttachment | undefined>>;
};

const EMPTY_CONVERSATION_FILES_INDEX: ConversationFilesIndex = {
  byName: EMPTY_ATTACHMENTS_BY_NAME,
  parentById: new Map<string, string>(),
  filesByMessageId: new Map<string, ReadonlyMap<string, TAttachment | undefined>>(),
};

/**
 * Conversation-wide counterpart of `buildFilesByName`, for a link that names a
 * file an earlier turn produced. The newest message that attached a file under
 * a basename decides it; within that message the per-turn rule holds: the same
 * stored file seen again keeps the later record, two different stored files
 * leave the name unresolved. An older message never fills in a name a newer
 * one left ambiguous.
 */
export function buildConversationFilesByName(
  messages: ReadonlyArray<TMessage> | null | undefined,
): ReadonlyMap<string, TAttachment> {
  const byName = new Map<string, TAttachment>();
  const decided = new Set<string>();
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const attachments = messages?.[i]?.attachments;
    if (!attachments?.length) {
      continue;
    }
    const own = buildFilesByName(attachments);
    for (const [key, resolved] of own) {
      if (decided.has(key)) {
        continue;
      }
      decided.add(key);
      if (resolved) {
        byName.set(key, resolved);
      }
    }
  }
  return byName.size === 0 ? EMPTY_ATTACHMENTS_BY_NAME : byName;
}

/**
 * Builds an ancestry-aware conversation file index from the messages cache.
 * When a referencing message carries a `parentMessageId` chain, lookups walk
 * only its ancestors (nearest first) so later messages and inactive sibling
 * branches cannot replace its target. Falls back to `byName` when no parent
 * chain is present.
 *
 * `resources` is filled with the UI resources of every message, by id, in the same pass: this runs
 * over the whole conversation each time a reply grows. An id is derived from the resource, so two
 * branches that share one share the resource, and ancestry does not matter.
 */
export function buildConversationFilesIndex(
  messages: ReadonlyArray<TMessage> | null | undefined,
  resources?: Map<string, UIResource>,
): ConversationFilesIndex {
  if (!messages?.length) {
    return EMPTY_CONVERSATION_FILES_INDEX;
  }
  const byName = buildConversationFilesByName(messages);
  const parentById = new Map<string, string>();
  const filesByMessageId = new Map<string, ReadonlyMap<string, TAttachment | undefined>>();

  for (const message of messages) {
    if (!message?.messageId) {
      continue;
    }
    if (typeof message.parentMessageId === 'string' && message.parentMessageId.length > 0) {
      parentById.set(message.messageId, message.parentMessageId);
    }
    if (message.attachments?.length) {
      const own = buildFilesByName(message.attachments);
      if (own.size > 0) {
        filesByMessageId.set(message.messageId, own);
      }
      if (resources) {
        addResources(resources, message.attachments);
      }
    }
  }

  if (byName.size === 0 && parentById.size === 0 && filesByMessageId.size === 0) {
    return EMPTY_CONVERSATION_FILES_INDEX;
  }

  return { byName, parentById, filesByMessageId };
}

function isConversationFilesIndex(
  fallback: ConversationFilesIndex | ReadonlyMap<string, TAttachment>,
): fallback is ConversationFilesIndex {
  return 'byName' in fallback && 'parentById' in fallback && 'filesByMessageId' in fallback;
}

function resolveFromFallback(
  fallback: ConversationFilesIndex | ReadonlyMap<string, TAttachment> | undefined,
  key: string,
  messageId?: string,
): TAttachment | undefined {
  if (!fallback || !key) {
    return undefined;
  }
  if (!isConversationFilesIndex(fallback)) {
    return fallback.get(key);
  }
  if (messageId && fallback.parentById.has(messageId)) {
    let cursor: string | undefined = fallback.parentById.get(messageId);
    const visited = new Set<string>([messageId]);
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const files = fallback.filesByMessageId.get(cursor);
      if (files?.has(key)) {
        return files.get(key);
      }
      cursor = fallback.parentById.get(cursor);
    }
    return undefined;
  }
  return fallback.byName.get(key);
}

function indexByName(
  attachments: ReadonlyArray<TAttachment> | undefined,
  include: (attachment: TAttachment) => boolean,
): ReadonlyMap<string, TAttachment>;
function indexByName(
  attachments: ReadonlyArray<TAttachment> | undefined,
  include: (attachment: TAttachment) => boolean,
  keepAmbiguous: true,
): ReadonlyMap<string, TAttachment | undefined>;
function indexByName(
  attachments: ReadonlyArray<TAttachment> | undefined,
  include: (attachment: TAttachment) => boolean,
  keepAmbiguous?: boolean,
): ReadonlyMap<string, TAttachment | undefined> {
  const byName = new Map<string, TAttachment | undefined>();
  const ambiguous = new Set<string>();
  for (const attachment of attachments ?? []) {
    if (!attachment?.filepath || !include(attachment)) {
      continue;
    }
    const key = mediaNameKey(attachment.filename ?? '');
    if (!key || ambiguous.has(key)) {
      continue;
    }
    const claimed = byName.get(key);
    if (claimed != null && attachmentFileKey(claimed) !== attachmentFileKey(attachment)) {
      ambiguous.add(key);
      if (keepAmbiguous) {
        byName.set(key, undefined);
      } else {
        byName.delete(key);
      }
      continue;
    }
    /** New, or a fresher record of the SAME file — a tool rewriting one path
     *  reuses its `file_id` and the later record carries the newer URL, so
     *  keeping the first would resolve to a stale one. Matches what
     *  `collectPhaseAttachments` and the attachment renderer both do. */
    byName.set(key, attachment);
  }
  return byName.size === 0 ? EMPTY_ATTACHMENTS_BY_NAME : byName;
}

function prefixMatchingPath(
  path: string,
  baseUrl: string,
  matches: (candidate: string) => boolean,
): string {
  if (!baseUrl || !path.startsWith('/') || path.startsWith('//')) {
    return path;
  }
  let prefix = baseUrl.replace(/\/+$/, '');
  let origin = '';
  if (/^https?:\/\//i.test(baseUrl)) {
    try {
      const base = new URL(baseUrl);
      prefix = base.pathname.replace(/\/+$/, '');
      origin = base.origin;
    } catch {
      return path;
    }
  }
  if (prefix && path.startsWith(prefix) && matches(path.slice(prefix.length))) {
    return `${origin}${path}`;
  }
  return matches(path) ? `${origin}${prefix}${path}` : path;
}

/**
 * Absolute URL for a stored file path.
 *
 * Root-relative paths the app serves itself — `/images/…` uploads and `/api/…`
 * downloads, which is what every code-execution artifact resolves to — must
 * carry the API base or the browser requests them against the origin root and
 * they 404 under a subpath deployment. Shared with `Image` so a rendered
 * attachment and an inline reference to that same attachment cannot disagree
 * about which paths need the prefix.
 */
export function toAbsoluteFilePath(path: string, baseUrl: string): string {
  return prefixMatchingPath(path, baseUrl, (candidate) => FILE_PATH_PATTERN.test(candidate));
}

/**
 * Absolute URL for a link destination: the file routes of `toAbsoluteFilePath` plus the pages
 * the client router serves (`/c/new`, `/login`, ...). Other root paths may belong to another
 * app on the same origin, so they are left alone.
 */
export function toAbsoluteLinkPath(path: string, baseUrl: string): string {
  return prefixMatchingPath(
    path,
    baseUrl,
    (candidate) => FILE_PATH_PATTERN.test(candidate) || isAppPagePath(candidate),
  );
}

/**
 * Lookup key for a markdown image destination, or `''` when the source is
 * already an address rather than a name — anything carrying a scheme, or a
 * root-relative path this app serves.
 *
 * A scheme is never looked up. A `sandbox:/mnt/data/…` source never arrives
 * with its scheme: `sandboxUrlTransform` reduces it to the bare path, which
 * resolves by name like any other reference. The last case matters: an author writing
 * `/api/files/…/chart.png` addressed one specific file, and reducing that to
 * `chart.png` could resolve it to a different attachment sharing the leaf and
 * display the wrong image.
 */
function mediaKeyFromSource(src: string): string {
  if (ABSOLUTE_SOURCE_PATTERN.test(src) || ADDRESSED_PATH_PATTERN.test(src)) {
    return '';
  }
  let decoded = src;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    /* A malformed escape is not a reference we can resolve; match the raw form. */
  }
  return mediaNameKey(decoded.split(/[?#]/, 1)[0]);
}

/**
 * The attachment a markdown image source refers to, or `undefined` when the
 * source is already resolvable or names nothing this turn produced — in which
 * case the caller keeps its existing behavior.
 */
export function resolveInlineMedia(
  src: string | undefined,
  byName: ReadonlyMap<string, TAttachment> | undefined,
): TAttachment | undefined {
  if (!src || byName == null || byName.size === 0) {
    return undefined;
  }
  const key = mediaKeyFromSource(src);
  return key ? byName.get(key) : undefined;
}

/**
 * Matches a markdown image source against a turn's attachments by exact resolved
 * filepath when `resolveInlineMedia` intentionally skipped basename lookup (e.g.
 * an explicit `/images/...` or `/api/files/...` address). Used only to recover
 * stored dimensions without changing the URL the author addressed.
 */
export function findAttachmentByPath(
  src: string | undefined,
  byName: ReadonlyMap<string, TAttachment> | undefined,
  baseUrl: string,
): TAttachment | undefined {
  if (!src || byName == null || byName.size === 0) {
    return undefined;
  }
  const target = toAbsoluteFilePath(src, baseUrl);
  for (const attachment of byName.values()) {
    if (attachment.filepath && toAbsoluteFilePath(attachment.filepath, baseUrl) === target) {
      return attachment;
    }
  }
  return undefined;
}

const SANDBOX_PATH_PREFIX = '/mnt/data/';
const SANDBOX_SCHEME_PATTERN = /^sandbox:(?:\/\/)?(?=\/mnt\/data\/)/i;

/**
 * Strips the `sandbox:` scheme (and optional empty `//` authority) when it
 * wraps a `/mnt/data/...` path, returning the bare path, or `undefined` for
 * any other URL. Kept pure here so the core entry stays free of `react-markdown`.
 */
export function stripSandboxScheme(url: string): string | undefined {
  const trimmed = url.trim();
  return SANDBOX_SCHEME_PATTERN.test(trimmed)
    ? trimmed.replace(SANDBOX_SCHEME_PATTERN, '')
    : undefined;
}

/**
 * Classifies a markdown link destination against the code sandbox. A
 * `/mnt/data/...` path is where the interpreter wrote the file, never an address
 * the browser can load, so `isSandboxPath` tells the caller not to emit a raw
 * anchor; `attachment` is the file it names, when there is one: the turn's own
 * first, then the conversation's (`fallback`), which is not consulted when the
 * turn names the file ambiguously. Other hrefs are not this function's business
 * and report `isSandboxPath: false`.
 */
export function resolveSandboxLink(
  href: string | undefined,
  byName: ReadonlyMap<string, TAttachment | undefined> | undefined,
  fallback?: ConversationFilesIndex | ReadonlyMap<string, TAttachment>,
  messageId?: string,
): { isSandboxPath: boolean; attachment?: TAttachment } {
  const trimmed = href?.trim() ?? '';
  const normalized = stripSandboxScheme(trimmed) ?? trimmed;
  const pathOnly = normalized.split(/[?#]/, 1)[0];
  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    /* Match the raw form, as `mediaKeyFromSource` does. */
  }
  if (!decoded.startsWith(SANDBOX_PATH_PREFIX)) {
    return { isSandboxPath: false };
  }
  const key = mediaNameKey(decoded);
  if (!key) {
    return { isSandboxPath: true };
  }
  return {
    isSandboxPath: true,
    attachment: byName?.has(key) ? byName.get(key) : resolveFromFallback(fallback, key, messageId),
  };
}
