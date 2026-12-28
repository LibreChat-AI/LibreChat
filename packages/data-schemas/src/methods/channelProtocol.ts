import { createHash } from 'node:crypto';
import { isPublicRun, CHANNEL_FILE_NAMES, sanitizeChannelFileName } from 'librechat-data-provider';
import type {
  ChannelRunAdmission,
  ChannelRunPrincipal,
  ChannelRunSnapshot,
  ChannelDeliveryPlan,
  ChannelDeliveryReceipt,
  ChannelResponseInput,
  ChannelResponseInputPart,
} from 'librechat-data-provider';
import type { ChannelRunRecord } from '~/models/channelRun';

export interface ChannelLaneScope {
  tenantId: string;
  channelId: string;
  agentId: string;
  principal: ChannelRunPrincipal;
  admission: Pick<ChannelRunAdmission, 'actor' | 'externalChannelId' | 'externalThreadKey'>;
}

export interface ChannelRunEnrollment extends ChannelLaneScope {
  workspaceId?: string;
  admission: ChannelRunAdmission;
}

export class ChannelRunConflict extends Error {
  constructor(
    readonly code:
      | 'event_conflict'
      | 'stale_fence'
      | 'invalid_transition'
      | 'delivery_incomplete'
      | 'private_run'
      | 'thread_route_changed',
  ) {
    super(code);
    this.name = 'ChannelRunConflict';
  }
}

export const digest = (value: object): string =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item != null && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([a], [b]) => {
                if (a === b) return 0;
                return a < b ? -1 : 1;
              }),
            )
          : item,
      ),
    )
    .digest('hex');
export function laneKey(scope: ChannelLaneScope): string {
  return digest({
    tenantId: scope.tenantId,
    channelId: scope.channelId,
    agentId: scope.agentId,
    thread: scope.admission.externalThreadKey,
    externalChannelId: scope.admission.externalChannelId,
    actor: scope.admission.actor,
    userId: scope.principal.userId,
    revision: scope.principal.channelRevision,
    linkRevision: scope.principal.linkRevision ?? null,
    linkId: scope.principal.linkId ?? null,
  });
}
/**
 * A private run, and one that keeps its files in a space of its thread, is stored under a thread ID
 * that no lane has, so that a server from before leaves it alone: it would write the answer where
 * everybody reads it, or open the space of the person. `laneOf` finds the lane.
 */
const HELD_LANE = 'held:';
export const heldLane = (laneId: string): string => `${HELD_LANE}${laneOf(laneId)}`;
export const isHeldLane = (laneId: string): boolean => laneId.startsWith(HELD_LANE);
export const laneOf = (laneId: string): string =>
  isHeldLane(laneId) ? laneId.slice(HELD_LANE.length) : laneId;
/** Both IDs that the runs of a lane can have. */
export const laneRuns = (laneId: string): { $in: string[] } => ({
  $in: [laneOf(laneId), heldLane(laneId)],
});

/**
 * The kinds of key a run of a channel can have. A server from before the second one refuses it
 * wherever it checks a key, so it neither starts nor resumes a run that is held back from it.
 */
const RUN_KEY = 'channel_run';
const HELD_RUN_KEY = 'channel_run_held';
export const channelKeyKind = (run: Pick<ChannelRunRecord, 'laneId'>): string =>
  isHeldLane(run.laneId) ? HELD_RUN_KEY : RUN_KEY;
export const isChannelKeyKind = (kind: string | undefined): boolean =>
  kind === RUN_KEY || kind === HELD_RUN_KEY;

/** Every step that writes where others read asks this first, whatever it writes. */
export function assertPublic(run: ChannelRunRecord): void {
  if (run.privacy != null && !isPublicRun(run)) throw new ChannelRunConflict('private_run');
}
/** A run that was stopped for its person's access has one end left, `finishPrivate`. Whatever else
 * the gateway asks for gets this answer, so that it takes back what it wrote and tells the person. */
export function assertNotStopped(run: Pick<ChannelRunRecord, 'privacy'>): void {
  if (run.privacy?.stopped) throw new ChannelRunConflict('private_run');
}

/** Whether the answer of a private run can go to the channel, or why not. */
export function channelPostState({
  state,
  snapshot,
  plan,
  privacy,
}: ChannelRunRecord): 'ready' | 'posting' | 'again' | 'failed' | 'gone' {
  if (privacy?.postedAt != null) {
    if (state === 'delivering') return 'posting';
    return state === 'delivered' ? 'again' : 'failed';
  }
  const seen = privacy?.shownAt != null && !privacy.undelivered;
  return seen && plan && state === 'delivered' && snapshot?.status === 'completed'
    ? 'ready'
    : 'gone';
}
/** Provider occurrence identity survives changes to the versioned execution principal. */
export function stopScopeKey(scope: ChannelLaneScope): string {
  return digest({
    tenantId: scope.tenantId,
    channelId: scope.channelId,
    actor: scope.admission.actor,
    thread: scope.admission.externalThreadKey,
    externalChannelId: scope.admission.externalChannelId,
  });
}
export const activeStates: ChannelRunRecord['state'][] = [
  'queued',
  'executing',
  'requires_action',
  'delivering',
  'blocked',
];

/** A projection cannot grant a different response authority to the next actor-lane turn. */
export function assertSnapshotBinding(run: ChannelRunRecord, snapshot: ChannelRunSnapshot): void {
  if (
    (snapshot.status === 'completed' && !snapshot.responseId) ||
    (snapshot.responseId != null && snapshot.responseId !== run.execution?.responseId)
  )
    throw new ChannelRunConflict('invalid_transition');
}

/** Confirm the provider identity appropriate to the immutable plan, on every confirmation path. */
export function assertDeliveryEvidence(
  run: ChannelRunRecord,
  receipt: ChannelDeliveryReceipt,
  previous: ChannelDeliveryReceipt | undefined,
): void {
  const part = run.plan?.parts.find((item) => item.operationId === receipt.operationId);
  if (
    !part ||
    (part.kind === 'artifact' &&
      (!part.artifactId ||
        !run.snapshot?.artifacts?.some((artifact) => artifact.artifactId === part.artifactId))) ||
    !previous ||
    (previous.externalMessageKey != null &&
      receipt.externalMessageKey != null &&
      previous.externalMessageKey !== receipt.externalMessageKey) ||
    (previous.externalFileId != null &&
      receipt.externalFileId != null &&
      previous.externalFileId !== receipt.externalFileId) ||
    (receipt.upload != null && digest(receipt.upload) !== digest(previous.upload ?? {})) ||
    (receipt.externalFileId != null &&
      previous.upload != null &&
      previous.upload.fileId !== receipt.externalFileId) ||
    (receipt.outcome === 'confirmed' &&
      ((part.kind === 'message' && !receipt.externalMessageKey) ||
        (part.kind === 'artifact' &&
          (!receipt.externalFileId ||
            (previous.upload != null && previous.upload.fileId !== receipt.externalFileId)))))
  )
    throw new ChannelRunConflict('invalid_transition');
}

export function leaseDeadline(now: number, leaseMs: number): number {
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs <= 0 ||
    !Number.isSafeInteger(now + leaseMs)
  )
    throw new Error('Invalid channel lease');
  return now + leaseMs;
}

/** Evidence is verified by the transport; storage binds it to the exact uncertain attempt. */
export function assertReconciliation(
  previous: Omit<ChannelDeliveryReceipt, 'operationId'> | undefined,
  receipt: Pick<ChannelDeliveryReceipt, 'attempts' | 'externalMessageKey' | 'externalFileId'>,
): void {
  if (
    !previous ||
    !['unknown', 'confirmed'].includes(previous.outcome) ||
    previous.attempts !== receipt.attempts ||
    (!receipt.externalMessageKey && !receipt.externalFileId) ||
    (previous.externalMessageKey && previous.externalMessageKey !== receipt.externalMessageKey) ||
    (previous.externalFileId && previous.externalFileId !== receipt.externalFileId) ||
    (previous.upload && previous.upload.fileId !== receipt.externalFileId) ||
    (previous.outcome === 'confirmed' &&
      (previous.externalMessageKey !== receipt.externalMessageKey ||
        previous.externalFileId !== receipt.externalFileId))
  )
    throw new ChannelRunConflict('invalid_transition');
}

const terminalSnapshots = ['completed', 'failed', 'cancelled'];

/** What is stored of a run that was stopped before it used its person's access: that it ended, and
 * nothing it wrote. Whatever it reports later is no answer. */
export function withoutAnswer(snapshot: ChannelRunSnapshot): ChannelRunSnapshot {
  const { responseId, status, elapsedMs } = snapshot;
  if (!terminalSnapshots.includes(status)) return { ...snapshot, text: '' };
  return { ...(responseId ? { responseId } : {}), status: 'cancelled', text: '', elapsedMs };
}

export function snapshotPatch(
  run: ChannelRunRecord,
  snapshot: ChannelRunSnapshot,
): Pick<ChannelRunRecord, 'state' | 'snapshot'> {
  assertSnapshotBinding(run, snapshot);
  if (
    run.snapshot &&
    terminalSnapshots.includes(run.snapshot.status) &&
    (run.snapshot.status !== snapshot.status ||
      run.snapshot.responseId !== snapshot.responseId ||
      run.snapshot.text !== snapshot.text)
  )
    throw new ChannelRunConflict('invalid_transition');
  if (run.state === 'delivering' && !terminalSnapshots.includes(snapshot.status))
    throw new ChannelRunConflict('invalid_transition');
  let state: ChannelRunRecord['state'] = 'delivering';
  if (snapshot.status === 'running') state = 'executing';
  else if (snapshot.status === 'requires_action') state = 'requires_action';
  const patch: Pick<ChannelRunRecord, 'state' | 'snapshot'> = {
    state,
    snapshot:
      snapshot.summary == null && run.snapshot?.summary
        ? { ...snapshot, summary: run.snapshot.summary }
        : snapshot,
  };
  if (run.plan && digest(patch.snapshot ?? {}) !== digest(run.snapshot ?? {}))
    throw new ChannelRunConflict('invalid_transition');
  return patch;
}

export function assertPlan(
  run: ChannelRunRecord,
  plan: ChannelDeliveryPlan,
  maxParts: number,
): void {
  if (
    !run.snapshot ||
    !terminalSnapshots.includes(run.snapshot.status) ||
    run.state !== 'delivering' ||
    !plan.parts.length ||
    plan.parts.length > maxParts ||
    new Set(plan.parts.map((part) => part.operationId)).size !== plan.parts.length ||
    !plan.parts.some((part) => part.required) ||
    plan.parts.some(
      (part) =>
        !part.operationId ||
        !['message', 'artifact'].includes(part.kind) ||
        (part.traceUrl != null && (part.required || part.kind !== 'message' || !part.traceUrl)) ||
        (part.kind === 'artifact' &&
          (!part.artifactId ||
            !run.snapshot?.artifacts?.some((artifact) => artifact.artifactId === part.artifactId))),
    )
  )
    throw new ChannelRunConflict('invalid_transition');
  assertSnapshotBinding(run, run.snapshot);
}

export function hasPermanentDeliveryFailure(run: ChannelRunRecord): boolean {
  return (
    run.plan?.parts.some(
      (part) =>
        part.required &&
        run.receipts.some(
          (receipt) =>
            receipt.operationId === part.operationId && receipt.outcome === 'permanent_failure',
        ),
    ) ?? false
  );
}

/** A permanent required failure is terminal even though successful delivery is impossible.
 * Unknown receipts never become eligible for resend. Optional unknown effects remain best effort. */
export function deliveryDisposition(
  run: ChannelRunRecord,
  maxParts: number,
): 'delivered' | 'failed' | 'cancelled' {
  if (!run.plan || !run.snapshot) throw new ChannelRunConflict('delivery_incomplete');
  assertPlan(run, run.plan, maxParts);
  if (
    run.receipts.length !== run.plan.parts.length ||
    new Set(run.receipts.map((receipt) => receipt.operationId)).size !== run.receipts.length
  )
    throw new ChannelRunConflict('invalid_transition');
  for (const receipt of run.receipts) assertDeliveryEvidence(run, receipt, receipt);
  if (
    run.receipts.some((receipt) => receipt.outcome === 'inflight') ||
    run.progress?.outcome === 'inflight'
  )
    throw new ChannelRunConflict('delivery_incomplete');
  const required = run.plan.parts
    .filter((part) => part.required)
    .map((part) => run.receipts.find((receipt) => receipt.operationId === part.operationId));
  if (hasPermanentDeliveryFailure(run)) return 'failed';
  if (required.some((receipt) => receipt?.outcome !== 'confirmed'))
    throw new ChannelRunConflict('delivery_incomplete');
  if (run.snapshot.status === 'completed') return 'delivered';
  if (run.snapshot.status === 'cancelled') return 'cancelled';
  return 'failed';
}

function sanitizeInlineLabel(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

const FILE_NAMES = new RegExp(`\\[${CHANNEL_FILE_NAMES}: ([^\\]\\n]*)(\\]?)`, 'g');

/** Whether the thread names a file that did not come with the message itself, by whole name and count. */
function namesUnopenedFile(context: string, attached: ReadonlyArray<{ filename: string }>) {
  const counts = new Map<string, number>();
  for (const { filename } of attached) {
    const clean = sanitizeChannelFileName(filename);
    if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  for (const [, raw, close] of context.matchAll(FILE_NAMES)) {
    if (close !== ']') return true;
    const name = sanitizeChannelFileName(raw);
    if (!name) continue;
    const remaining = counts.get(name) ?? 0;
    if (remaining <= 0) return true;
    counts.set(name, remaining - 1);
  }
  return false;
}

/** Deterministic prompt assembly shared by preparation, request authorization, and response binding. */
export function buildChannelResponseInput(
  run: Pick<ChannelRunRecord, 'admission' | 'execution' | 'inboundFiles'>,
): ChannelResponseInput {
  const sections: string[] = [];
  const ingested = run.inboundFiles?.ingested ?? [];
  if (run.execution?.viewedChannelId) {
    sections.push(
      `[Slack Assistant context: the user currently has Slack channel ${run.execution.viewedChannelId} open beside this thread. Channel messages are not attached automatically.]`,
    );
  } else if (run.execution?.viewedChannelId === null) {
    sections.push(
      '[Slack Assistant context: the user is no longer viewing a Slack channel beside this thread.]',
    );
  }
  if (run.execution?.threadContext) {
    sections.push(run.execution.threadContext);
    if (namesUnopenedFile(run.execution.threadContext, ingested))
      sections.push(
        `[Of the files named above as "${CHANNEL_FILE_NAMES}" you only have the names. If the user asks about one of them, say: "I can see the name of that file but cannot open it. Attach it to your message."]`,
      );
  }
  for (const file of ingested) {
    if (file.kind === 'text' && file.inlineText) {
      sections.push(file.inlineText);
    }
  }
  const skipped = run.inboundFiles?.skipped ?? [];
  const overflow = run.admission.overflowFiles ?? 0;
  const unreadable = run.admission.unreadableFiles ?? 0;
  if (skipped.length > 0 || overflow > 0 || unreadable > 0) {
    const details = skipped.map(
      (item) => `${sanitizeInlineLabel(item.filename) || 'file'} (${item.reason})`,
    );
    if (unreadable > 0) {
      details.push(`${unreadable} external or unavailable Slack attachment(s) could not be read`);
    }
    if (overflow > 0) {
      details.push(`${overflow} additional file(s) omitted beyond the per-message limit`);
    }
    sections.push(
      `[Slack attachment notice: some files from the user's message could not be attached: ${details.join(', ')}.]`,
    );
  }
  const userText = run.admission.input.trim()
    ? run.admission.input
    : 'Please inspect the attached file(s).';
  const text = sections.length ? `${sections.join('\n\n')}\n\n${userText}` : userText;
  const mediaFiles = ingested.filter(
    (file) => (file.kind === 'image' || file.kind === 'document') && Boolean(file.fileId),
  );
  if (!mediaFiles.length) return text;
  const content: ChannelResponseInputPart[] = [
    { type: 'input_text', text },
    ...mediaFiles.map(
      (file): ChannelResponseInputPart =>
        file.kind === 'image'
          ? { type: 'input_image', file_id: file.fileId! }
          : { type: 'input_file', file_id: file.fileId!, filename: file.filename },
    ),
  ];
  return [{ type: 'message', role: 'user', content }];
}

/** Exact equality check for string or structured channel Responses inputs. */
export function channelResponseInputsEqual(
  actual: unknown,
  expected: ChannelResponseInput,
): boolean {
  if (typeof expected === 'string') return actual === expected;
  if (!Array.isArray(actual)) return false;
  return digest({ input: actual }) === digest({ input: expected });
}
