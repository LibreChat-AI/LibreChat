import { A2A_DROPPED_FILE_TYPE, Tools } from 'librechat-data-provider';
import type { TAttachment, TFile, WorkspaceChange } from 'librechat-data-provider';
import { BACKGROUND_STATUS_ATTACHMENT_TYPE } from './parts/handle';

/** The file an attachment stands for: its `file_id`, else its `filepath`. */
export function attachmentFileKey(attachment: TAttachment): string | undefined {
  const { file_id, filepath } = attachment as Partial<TFile>;
  return file_id ?? filepath;
}

function ownerOf(attachment: TAttachment): {
  toolCallId?: string;
  agentId?: string;
} {
  const owned = attachment as { toolCallId?: string; agentId?: string };
  return { toolCallId: owned.toolCallId, agentId: owned.agentId };
}

function droppedFileQualifier(attachment: TAttachment): string | undefined {
  const { type } = attachment as { type?: string };
  if (type !== A2A_DROPPED_FILE_TYPE) {
    return undefined;
  }
  const filename = attachment.filename ?? '';
  const reason = attachment.droppedReason ?? '';
  return `${filename}:${reason}`;
}

/**
 * Stable identity for an attachment: `file_id ?? filepath` scoped by
 * `toolCallId` and `agentId`, else `type:toolCallId` with the same optional agent scope for unkeyed tool
 * artifacts like file_search citations. `undefined` means the row has no
 * stable identity and must never be compared to another, two entries that
 * cannot be told apart are two entries, not one.
 *
 * The ownership dimensions are not decoration. Sibling code calls can share a
 * claimed `file_id` for the same filename and handoff agents can repeat
 * provider tool ids, so `file_id` alone collapses attachments the merge in
 * `useAttachments` deliberately keeps as separate cards, which is why that
 * merge is the caller this lives next to, rather than a second definition.
 */
export function attachmentIdentity(attachment: TAttachment): string | undefined {
  const { type } = attachment as { type?: string };
  const { toolCallId, agentId } = ownerOf(attachment);
  const fileKey = attachmentFileKey(attachment);
  if (fileKey) {
    if (toolCallId == null) {
      return fileKey;
    }
    return agentId ? `${fileKey}::${toolCallId}::${agentId}` : `${fileKey}::${toolCallId}`;
  }
  if (type != null && toolCallId != null) {
    const qualifier = droppedFileQualifier(attachment);
    const base = qualifier != null ? `${type}:${toolCallId}:${qualifier}` : `${type}:${toolCallId}`;
    return agentId ? `${base}::${agentId}` : base;
  }
  return undefined;
}

function toolCallIdOf(attachment: TAttachment): string | undefined {
  return (attachment as { toolCallId?: string }).toolCallId;
}

function agentIdOf(attachment: TAttachment): string | undefined {
  return (attachment as { agentId?: string }).agentId;
}

function nonFileBucketKey(attachment: TAttachment): string | undefined {
  if (attachmentFileKey(attachment)) {
    return undefined;
  }
  const { type } = attachment as { type?: string };
  const toolCallId = toolCallIdOf(attachment);
  if (type == null || toolCallId == null) {
    return undefined;
  }
  const qualifier = droppedFileQualifier(attachment);
  return qualifier != null ? `${type}:${toolCallId}:${qualifier}` : `${type}:${toolCallId}`;
}

/** Missing ownership is a compatibility wildcard for historical rows; two
 * known unequal owners identify distinct executions. */
function nonFileOwnersCompatible(left: TAttachment, right: TAttachment): boolean {
  const leftAgentId = agentIdOf(left);
  const rightAgentId = agentIdOf(right);
  const leftStepId = left.stepId;
  const rightStepId = right.stepId;
  return (
    (leftAgentId == null || rightAgentId == null || leftAgentId === rightAgentId) &&
    (leftStepId == null || rightStepId == null || leftStepId === rightStepId)
  );
}

/** Stable file identity shared with the message renderer. Non-file DB/live
 * reconciliation additionally compares its producer ownership below. */
const attachmentKey = attachmentIdentity;

/**
 * Wildcard-tolerant match for the lifecycle overlay: a missing `toolCallId`
 * or `agentId` on either side matches (preview-sync records are bare
 * `{file_id, ...}`); only DISTINCT values keep same-file entries separate.
 */
function matchesLiveEntry(db: TAttachment, live: TAttachment): boolean {
  const key = attachmentFileKey(db);
  if (!key || attachmentFileKey(live) !== key) {
    return false;
  }
  const dbToolCallId = toolCallIdOf(db);
  const liveToolCallId = toolCallIdOf(live);
  if (dbToolCallId != null && liveToolCallId != null && dbToolCallId !== liveToolCallId) {
    return false;
  }
  const dbAgentId = agentIdOf(db);
  const liveAgentId = agentIdOf(live);
  return dbAgentId == null || liveAgentId == null || dbAgentId === liveAgentId;
}

/**
 * A message's stored attachments reconciled with the live ones the stream and preview polling
 * delivered for it. Returns one of its inputs unchanged when the other is empty.
 */
export function mergeAttachments(
  attachments: TAttachment[] | undefined,
  live: TAttachment[] | undefined,
): TAttachment[] {
  if (!attachments || attachments.length === 0) {
    return live ?? [];
  }
  if (!live || live.length === 0) {
    return attachments;
  }
  /* DB-loaded attachments are the source of truth for which
   * attachments belong to this message, but live entries (from the
   * SSE handler / `useAttachmentPreviewSync` polling) carry fresher
   * lifecycle fields (`status`, `text`, `textFormat`,
   * `previewError`). Without this merge, the deferred-preview flow
   * would render "stuck pending" forever on a loaded conversation:
   * the message saved to DB at end-of-run has the immediate-persist
   * snapshot (`status: 'pending'`, `text: null`); the file record
   * itself updates to `'ready'` later, but the message's
   * `attachments` array doesn't get rewritten. Polling fetches the
   * resolved record into `messageAttachmentsMap`; merging here lets
   * `artifactTypeForAttachment` see the resolved text/textFormat
   * and route through the proper PanelArtifact card. */
  const dbKeys = new Set<string>();
  const nonFileBuckets = new Map<string, TAttachment[]>();
  const merged = attachments.map((db) => {
    const key = attachmentKey(db);
    if (!key) {
      return db;
    }
    const fileKey = attachmentFileKey(db);
    if (fileKey) {
      /** Partial live file records must still be reachable by their
       * less-specific keys so an overlaid entry isn't re-appended below:
       * bare records key by file key, and agent-less records by
       * fileKey::toolCallId. */
      dbKeys.add(key);
      dbKeys.add(fileKey);
      const toolCallId = toolCallIdOf(db);
      if (toolCallId != null) {
        dbKeys.add(`${fileKey}::${toolCallId}`);
      }
    } else {
      const bucketKey = nonFileBucketKey(db);
      if (bucketKey) {
        const bucket = nonFileBuckets.get(bucketKey) ?? [];
        bucket.push(db);
        nonFileBuckets.set(bucketKey, bucket);
      }
    }
    const liveEntry = live.find((a) => matchesLiveEntry(db, a));
    return liveEntry ? ({ ...db, ...liveEntry } as TAttachment) : db;
  });
  /* Live-only entries with a stable identity are kept, not discarded: a
   * background code task's harvested files arrive via SSE anchored to a
   * message whose DB `attachments` snapshot predates them (the row is
   * patched post-finalize), so treating the DB list as exhaustive would
   * make those files vanish until a full reload. Entries whose key is
   * compatible DB file key or non-file owner are replay duplicates, while
   * entries with no stable identity at all cannot be reconciled; both are
   * dropped. */
  const liveOnly = live.filter((a) => {
    const key = attachmentKey(a);
    if (key == null) {
      return false;
    }
    if (attachmentFileKey(a)) {
      return !dbKeys.has(key);
    }
    const bucketKey = nonFileBucketKey(a);
    if (!bucketKey) {
      return false;
    }
    return !nonFileBuckets.get(bucketKey)?.some((db) => nonFileOwnersCompatible(db, a));
  });
  return liveOnly.length > 0 ? [...merged, ...liveOnly] : merged;
}

/** Identity of a re-emitted web-search snapshot: its tool call, turn, agent,
 *  and host step. Scoped to `web_search` because that is the flow whose server
 *  helper rebuilds and rewrites the whole payload on each highlight. The
 *  provider reuses ids such as `call_0` across turns and the host can reuse a
 *  turn number within one message, so the SDK step is part of the identity. */
function searchSnapshotKeyOf(attachment: TAttachment): string | undefined {
  if (attachment.type !== Tools.web_search) {
    return undefined;
  }
  const { toolCallId, stepId = '' } = attachment;
  if (!toolCallId) {
    return undefined;
  }
  const turn = attachment[Tools.web_search]?.turn ?? 0;
  return `${agentIdOf(attachment) ?? ''}:${toolCallId}:${turn}:${stepId}`;
}

/**
 * The live attachments with a search's newer snapshot in place of its last one, or `undefined` when
 * `incoming` is no search held already. The server sends a search again in full after every
 * highlight update, with the same call and turn and no file id, so appended each copy would draw
 * its images, products and places once more, and dropped the later sources would never show.
 */
export function replaceSearchSnapshot(
  held: TAttachment[],
  incoming: TAttachment,
): TAttachment[] | undefined {
  const key = searchSnapshotKeyOf(incoming);
  if (key == null) {
    return undefined;
  }
  const index = held.findIndex((attachment) => searchSnapshotKeyOf(attachment) === key);
  if (index === -1) {
    return undefined;
  }
  const next = [...held];
  next[index] = incoming;
  return next;
}

function isNonFileAttachmentType(type: string | undefined): boolean {
  if (type == null) {
    return false;
  }
  return (
    type === BACKGROUND_STATUS_ATTACHMENT_TYPE ||
    type === A2A_DROPPED_FILE_TYPE ||
    type === Tools.web_search ||
    type === Tools.ui_resources ||
    type === Tools.file_search ||
    type === Tools.memory
  );
}

function dedupFileKey(attachment: TAttachment): string | undefined {
  const { type } = attachment as { type?: string };
  if (isNonFileAttachmentType(type)) {
    return undefined;
  }
  const key = attachmentFileKey(attachment);
  return key && key.length > 0 ? key : undefined;
}

/** `updatedAt ?? createdAt`, parsed to ms; missing or unparseable returns 0. */
function writeTimeMs(attachment: TAttachment): number {
  const file = attachment as Partial<TFile>;
  const value = file.updatedAt ?? file.createdAt;
  if (value == null) {
    return 0;
  }
  const ms = new Date(value as string | number | Date).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function distinctReusedCallOwners(left: TAttachment, right: TAttachment): boolean {
  if (left.toolCallId !== right.toolCallId) {
    return false;
  }
  const leftStep = left.stepId;
  const rightStep = right.stepId;
  if (leftStep != null && rightStep != null && leftStep !== rightStep) {
    return true;
  }
  const leftAgent = agentIdOf(left);
  const rightAgent = agentIdOf(right);
  return leftAgent != null && rightAgent != null && leftAgent !== rightAgent;
}

/**
 * Maps Attachments by `toolCallId` for quick lookup. Attachments are assumed
 * to belong to one message: when the same file repeats (e.g. a tool call
 * rewrites the file it produced earlier in the message), only the copy with
 * the newest write time survives (ties keep the higher array index), so a
 * message never shows the same file twice. Two executions that reuse the same
 * provider `toolCallId` under distinct `stepId` or `agentId` owners stay
 * separate so `filterAttachmentsForPart` can route each step's own output.
 * Array order is not guaranteed to be chronological (a background-run harvest
 * can append an older copy after a newer foreground rewrite), so only entries
 * that will actually be grouped (non-empty `toolCallId`) compete for
 * survivorship; an unlinked duplicate is dropped as always and never hides a
 * linked copy. Non-file attachments (synthetic status markers, web search,
 * MCP UI resources, or entries without `file_id`/`filepath`) never collapse.
 */
export function mapAttachments(
  attachments: Array<TAttachment | null | undefined>,
): Record<string, TAttachment[] | undefined> {
  const attachmentMap: Record<string, TAttachment[] | undefined> = {};

  const identities = attachments.map((attachment) =>
    attachment == null ? undefined : dedupFileKey(attachment),
  );
  const survivorsByIdentity = new Map<
    string,
    Array<{ index: number; time: number; attachment: TAttachment }>
  >();
  attachments.forEach((attachment, index) => {
    if (attachment == null) {
      return;
    }
    const identity = identities[index];
    if (identity == null || !attachment.toolCallId) {
      return;
    }
    const time = writeTimeMs(attachment);
    const group = survivorsByIdentity.get(identity);
    if (!group) {
      survivorsByIdentity.set(identity, [{ index, time, attachment }]);
      return;
    }
    const kept: Array<{ index: number; time: number; attachment: TAttachment }> = [];
    let candidateWins = true;
    for (const current of group) {
      if (distinctReusedCallOwners(current.attachment, attachment)) {
        kept.push(current);
        continue;
      }
      if (time > current.time || (time === current.time && index > current.index)) {
        continue;
      }
      candidateWins = false;
      kept.push(current);
    }
    if (candidateWins) {
      kept.push({ index, time, attachment });
    }
    survivorsByIdentity.set(identity, kept);
  });

  const survivingIndices = new Set<number>();
  for (const group of survivorsByIdentity.values()) {
    for (const entry of group) {
      survivingIndices.add(entry.index);
    }
  }

  attachments.forEach((attachment, index) => {
    if (attachment === null || attachment === undefined) {
      return;
    }
    const identity = identities[index];
    if (identity != null && !survivingIndices.has(index)) {
      return;
    }
    const key = attachment.toolCallId || '';
    if (key.length === 0) {
      return;
    }

    if (!attachmentMap[key]) {
      attachmentMap[key] = [];
    }

    attachmentMap[key]?.push(attachment);
  });

  return attachmentMap;
}

/** An attachment recording a file an agent changed in a workspace that keeps its state. */
export type WorkspaceChangeAttachment = TAttachment & { workspaceChange: WorkspaceChange };

/**
 * Splits a message's attachments into the ones drawn beside its parts and the files changed in a
 * stateful workspace, which are summarized once for the message. The latest record of a file wins
 * and takes the position of its latest change.
 */
export function partitionWorkspaceChanges(attachments?: TAttachment[]): {
  inlineAttachments: TAttachment[];
  workspaceChanges: WorkspaceChangeAttachment[];
} {
  const inlineAttachments: TAttachment[] = [];
  const changesByFile = new Map<string, WorkspaceChangeAttachment>();

  for (const attachment of attachments ?? []) {
    const change = attachment.workspaceChange;
    if (change?.profile !== 'stateful' || !attachment.filepath) {
      inlineAttachments.push(attachment);
      continue;
    }

    const file = attachment as Partial<TFile> & { agentId?: string };
    const key = file.file_id ?? `${file.agentId ?? ''}:${change.path}`;
    changesByFile.delete(key);
    changesByFile.set(key, attachment as WorkspaceChangeAttachment);
  }

  return { inlineAttachments, workspaceChanges: Array.from(changesByFile.values()) };
}
