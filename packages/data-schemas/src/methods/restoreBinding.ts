import { createHash, randomUUID } from 'node:crypto';
import { isCodeWorkspaceSelection } from 'librechat-data-provider';
import type { CodeWorkspaceSelection } from 'librechat-data-provider';
import type { FilterQuery, Model, UpdateQuery } from 'mongoose';
import type { ManagedLane, RestoreIntent } from './restoreAdmission';
import type { IConversation } from '~/types';
import {
  getUserId,
  getTenantId,
  isReservedTenantId,
  SYSTEM_TENANT_ID,
} from '~/config/tenantContext';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { buildRetentionVisibilityFilter } from '~/utils/retention';
import { isRestoreTarget, physicalLane } from './restoreAdmission';

export interface RestoreBindingScope {
  user: string;
  tenantId: string;
  conversationId: string;
  /** Mongo row incarnation, not the reusable conversation ID. */
  row: string;
}

/** Incarnations in this contract are LibreChat route selectors, not worker-local directory keys. */
interface BindingRequest {
  scope: RestoreBindingScope;
  selection: CodeWorkspaceSelection;
  expected: { revision: number | null; epoch: number | null; lane: ManagedLane };
}

export interface RestoreBindingRequest extends BindingRequest {
  target: ManagedLane;
  intent: RestoreIntent;
}

export interface RestoreBindingGrant {
  token: string;
  request: RestoreBindingRequest;
}

/** Authenticated verifier result, not the grant-only commit digest or a caller-provided pin. */
export interface RestoreBindingEvidence {
  operation: string;
  fingerprint: string;
  holder: string;
  epoch: number;
  pin: string;
}

export interface RestoreRunRequest extends BindingRequest {
  /** Required for restored lanes, from the private owner-scoped binding projection. */
  expected: BindingRequest['expected'] & { evidencePin?: string };
  /** A nonreused execution attempt ID. Retries must keep the same binding observation. */
  executionId: string;
}

export interface RestoreRunGrant {
  token: string;
  request: RestoreRunRequest;
}

export interface RestoreRunAdmission {
  grant: RestoreRunGrant;
  binding: RestoreBindingRun;
}

export interface RestoreRunDrain {
  state: 'drained';
  grant: RestoreRunGrant;
}

export function conversationWorkspaceInstanceId(
  user: string,
  conversation: string,
  environment: string,
): string {
  return createHash('sha256')
    .update('librechat-conversation-workspace-v1\0')
    .update(JSON.stringify([user, conversation, environment]))
    .digest('hex');
}

function opaque(value: string): boolean {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value
  );
}

function counter(value: number | null, headroom: number): boolean {
  return (
    value === null ||
    (Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - headroom)
  );
}

function owns(scope: RestoreBindingScope): boolean {
  return (
    opaque(scope.user) &&
    opaque(scope.conversationId) &&
    typeof scope.row === 'string' &&
    /^[a-f0-9]{24}$/.test(scope.row) &&
    opaque(scope.tenantId) &&
    scope.tenantId !== SYSTEM_TENANT_ID &&
    !isReservedTenantId(scope.tenantId) &&
    getUserId() === scope.user &&
    getTenantId() === scope.tenantId
  );
}

function scoped(scope: RestoreBindingScope): FilterQuery<IConversation> {
  return {
    _id: scope.row,
    user: scope.user,
    tenantId: scope.tenantId,
    conversationId: scope.conversationId,
  };
}

// Admission only: these predicates cannot prevent legacy writers from stamping TTL later.
const eligible: FilterQuery<IConversation> = {
  expiredAt: null,
  retentionDeadline: null,
  isTemporary: { $in: [false, null] },
  isArchived: { $in: [false, null] },
  subagentThread: { $exists: false },
};

function binding(request: BindingRequest): FilterQuery<IConversation> | null {
  const { scope, selection, expected } = request;
  const { lane, revision, epoch } = expected;
  if (
    !owns(scope) ||
    !isCodeWorkspaceSelection(selection) ||
    selection.checkout !== 'isolated' ||
    selection.additionalWorkspaceIds != null ||
    selection.agentIds != null ||
    lane.checkout !== selection.workspaceId ||
    !opaque(lane.controlPlane) ||
    !opaque(lane.worker) ||
    !opaque(lane.pairing) ||
    !/^[a-f0-9]{64}$/.test(lane.incarnation) ||
    !counter(revision, 2) ||
    !counter(epoch, 1)
  )
    return null;

  const original = conversationWorkspaceInstanceId(
    scope.user,
    scope.conversationId,
    selection.environmentId,
  );
  const previous = {
    'codeRestoredLane.environmentId': selection.environmentId,
    'codeRestoredLane.controlPlane': lane.controlPlane,
    'codeRestoredLane.worker': lane.worker,
    'codeRestoredLane.pairing': lane.pairing,
    'codeRestoredLane.checkout': lane.checkout,
    'codeRestoredLane.incarnation': lane.incarnation,
  };
  return {
    ...scoped(scope),
    codeEnvironmentMode: 'attached',
    codeWorkspaces: [selection],
    codeAttachmentEpoch: epoch ?? { $exists: false },
    ...(original === lane.incarnation ? { codeRestoredLane: { $exists: false } } : previous),
  };
}

function restoreFilter(request: RestoreBindingRequest): FilterQuery<IConversation> | null {
  const filter = binding(request);
  const { scope, selection, expected, target, intent } = request;
  if (
    filter == null ||
    !/^[a-f0-9]{64}$/.test(target.incarnation) ||
    !isRestoreTarget(expected.lane, target) ||
    target.incarnation ===
      conversationWorkspaceInstanceId(scope.user, scope.conversationId, selection.environmentId) ||
    !opaque(intent.key) ||
    !opaque(intent.authority) ||
    !opaque(intent.selector)
  )
    return null;
  return filter;
}

function identity({ scope, selection, expected }: BindingRequest) {
  return [
    scope.user,
    scope.tenantId,
    scope.conversationId,
    scope.row,
    selection.environmentId,
    selection.workspaceId,
    selection.checkout,
    selection.agentIds,
    selection.additionalWorkspaceIds,
    expected.revision,
    expected.epoch,
    physicalLane(scope.tenantId, expected.lane),
  ];
}

function runFingerprint(request: RestoreRunRequest): string {
  const { evidencePin } = request.expected;
  return createHash('sha256')
    .update(
      JSON.stringify([
        identity(request),
        request.executionId,
        ...(evidencePin === undefined ? [] : [evidencePin]),
      ]),
    )
    .digest('hex');
}

function runFilter(request: RestoreRunRequest): FilterQuery<IConversation> | null {
  const filter = binding(request);
  if (filter == null || !opaque(request.executionId)) return null;
  const { evidencePin, revision, epoch } = request.expected;
  const restored = 'codeRestoredLane.incarnation' in filter;
  if (!restored) return evidencePin === undefined ? filter : null;
  if (
    !isRestoreEvidencePin(evidencePin) ||
    revision == null ||
    epoch == null ||
    epoch < 1 ||
    revision <= epoch
  ) {
    return null;
  }
  return { ...filter, codeRestoreEvidencePin: evidencePin };
}

export function restoreBindingFingerprint(request: RestoreBindingRequest): string {
  const { scope, target, intent } = request;
  return createHash('sha256')
    .update(
      JSON.stringify([
        identity(request),
        physicalLane(scope.tenantId, target),
        intent.key,
        intent.selector,
        intent.authority,
      ]),
    )
    .digest('hex');
}

/** Grant-only commit digest; never sufficient without the independently verified pin. */
function commitDigest(token: string, request: RestoreBindingRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([token, restoreBindingFingerprint(request)]))
    .digest('hex');
}

export function isRestoreEvidencePin(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

export function restoreBindingEvidenceIdentity({
  token,
  request,
}: RestoreBindingGrant): Omit<RestoreBindingEvidence, 'pin'> {
  return {
    operation: request.intent.key,
    fingerprint: restoreBindingFingerprint(request),
    holder: createHash('sha256').update(token).digest('hex'),
    epoch: (request.expected.epoch ?? 0) + 1,
  };
}

export function matchesRestoreBindingEvidence(
  grant: RestoreBindingGrant,
  evidence: RestoreBindingEvidence | null,
): evidence is RestoreBindingEvidence {
  if (!isRestoreEvidencePin(evidence?.pin)) return false;
  const identity = restoreBindingEvidenceIdentity(grant);
  return (
    evidence.operation === identity.operation &&
    evidence.fingerprint === identity.fingerprint &&
    evidence.holder === identity.holder &&
    evidence.epoch === identity.epoch
  );
}

interface Ports {
  /** Prove durable drain of this exact grant and prevent late execution under it. */
  verifyRunDrain?: (grant: RestoreRunGrant) => Promise<RestoreRunDrain | null>;
}

/** Unwired Mongo contract. Only this Conversation row coordinates these managed claims.
 * Requires exclusive binding of the physical lane to this row. The legacy run reader is not
 * admission under this contract, and this store cannot fence other ingress or worker paths. */
export function createRestoreBindingStore(
  mongoose: typeof import('mongoose'),
  { verifyRunDrain }: Ports = {},
): RestoreBindingStore {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const options = { timestamps: false, writeConcern: { w: 'majority' as const } };
  async function write(filter: FilterQuery<IConversation>, update: UpdateQuery<IConversation>) {
    const result = await withoutMeiliIndexing(Conversation.updateOne(filter, update, options));
    return result.modifiedCount === 1;
  }
  return {
    async reserve(input: RestoreBindingRequest): Promise<RestoreBindingGrant | null> {
      const request = structuredClone(input);
      const filter = restoreFilter(request);
      if (filter == null) return null;
      const token = randomUUID();
      const granted = await write(
        {
          ...filter,
          ...eligible,
          codeEnvironmentRevision: request.expected.revision ?? { $exists: false },
          codeRestoreGrant: { $exists: false },
          codeRunGrant: { $exists: false },
        },
        {
          $set: { codeRestoreGrant: { token, fingerprint: restoreBindingFingerprint(request) } },
          $inc: { codeEnvironmentRevision: 1 },
        },
      );
      return granted ? { token, request } : null;
    },
    /** Call only after verifying the exact terminal result for this grant. */
    async replace(input: RestoreBindingGrant, evidence: RestoreBindingEvidence): Promise<boolean> {
      const grant = structuredClone(input);
      const { token, request } = grant;
      const filter = restoreFilter(request);
      if (filter == null || !opaque(token) || !matchesRestoreBindingEvidence(grant, evidence))
        return false;
      return write(
        {
          ...filter,
          ...eligible,
          codeEnvironmentRevision: (request.expected.revision ?? 0) + 1,
          codeRunGrant: { $exists: false },
          'codeRestoreGrant.token': token,
          'codeRestoreGrant.fingerprint': restoreBindingFingerprint(request),
        },
        {
          $set: {
            codeRestoredLane: { ...request.target, environmentId: request.selection.environmentId },
            codeRestoreCommit: commitDigest(token, request),
            codeRestoreEvidencePin: evidence.pin,
          },
          $unset: { codeRestoreGrant: 1, laneGit: 1 },
          $inc: { codeEnvironmentRevision: 1, codeAttachmentEpoch: 1 },
        },
      );
    },
    async isCommitted(
      input: RestoreBindingGrant,
      evidence: RestoreBindingEvidence,
    ): Promise<boolean> {
      const grant = structuredClone(input);
      const { token, request } = grant;
      if (
        !opaque(token) ||
        restoreFilter(request) == null ||
        !matchesRestoreBindingEvidence(grant, evidence)
      )
        return false;
      const { scope, selection, target, expected } = request;
      // Reconcile the exact write under the existing read visibility, not new admission.
      const found = await Conversation.exists({
        ...scoped(scope),
        ...buildRetentionVisibilityFilter<IConversation>(),
        subagentThread: { $exists: false },
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [selection],
        codeAttachmentEpoch: (expected.epoch ?? 0) + 1,
        codeRestoreCommit: commitDigest(token, request),
        codeRestoreEvidencePin: evidence.pin,
        'codeRestoredLane.environmentId': selection.environmentId,
        'codeRestoredLane.controlPlane': target.controlPlane,
        'codeRestoredLane.worker': target.worker,
        'codeRestoredLane.pairing': target.pairing,
        'codeRestoredLane.checkout': target.checkout,
        'codeRestoredLane.incarnation': target.incarnation,
      })
        .read('primary')
        .readConcern('majority');
      return found != null;
    },
    async claimRun(input) {
      const request = structuredClone(input);
      const filter = runFilter(request);
      if (filter == null) return null;
      const { evidencePin, revision } = request.expected;
      if (evidencePin !== undefined && verifyRunDrain == null) return null;
      const token = randomUUID();
      const fingerprint = runFingerprint(request);
      const snapshot = await withoutMeiliIndexing(
        Conversation.findOneAndUpdate(
          {
            ...filter,
            ...eligible,
            codeEnvironmentRevision: request.expected.revision ?? { $exists: false },
            codeRestoreGrant: { $exists: false },
            codeRunGrant: { $exists: false },
          },
          {
            $set: { codeRunGrant: { token, fingerprint } },
            $inc: { codeEnvironmentRevision: 1 },
          },
          { ...options, new: true },
        ),
      )
        .select(
          '-_id conversationId codeEnvironmentMode codeWorkspaces +codeAttachmentEpoch +codeRestoredLane +codeEnvironmentRevision' +
            (evidencePin === undefined ? '' : ' +codeRestoreEvidencePin'),
        )
        .lean<RestoreBindingRun>();
      if (snapshot == null) return null;
      if (
        evidencePin !== undefined &&
        (snapshot.codeRestoreEvidencePin !== evidencePin ||
          snapshot.codeEnvironmentRevision !== (revision ?? 0) + 1)
      ) {
        throw new Error('Restored run claim returned an inconsistent post-image');
      }
      return { grant: { token, request }, binding: snapshot };
    },
    async releaseRun(input) {
      if (verifyRunDrain == null) return false;
      const grant = structuredClone(input);
      const { token, request } = grant;
      const filter = runFilter(request);
      if (filter == null || !opaque(token)) return false;
      const fingerprint = runFingerprint(request);
      const evidence = await verifyRunDrain(structuredClone(grant));
      if (
        evidence?.state !== 'drained' ||
        evidence.grant.token !== token ||
        runFingerprint(evidence.grant.request) !== fingerprint
      )
        return false;
      // The fingerprint includes the acquisition revision; legacy run reads can bump the
      // row revision but cannot replace this holder. Eligibility is not required for cleanup.
      // Neither elapsed time nor a miss releases it.
      return write(
        { ...filter, 'codeRunGrant.token': token, 'codeRunGrant.fingerprint': fingerprint },
        { $unset: { codeRunGrant: 1 } },
      );
    },
  };
}

export interface RestoreBindingStore {
  reserve(input: RestoreBindingRequest): Promise<RestoreBindingGrant | null>;
  replace(input: RestoreBindingGrant, evidence: RestoreBindingEvidence): Promise<boolean>;
  /** Evidence of a canonical binding write, never authority to release a worker fence. */
  isCommitted(input: RestoreBindingGrant, evidence: RestoreBindingEvidence): Promise<boolean>;
  /** Restored lanes require a drain verifier. Only the original CAS winner gets a grant;
   * a miss or lost write reply never authorizes execution. */
  claimRun(input: RestoreRunRequest): Promise<RestoreRunAdmission | null>;
  /** Without a positive result from the injected verifier, the holder stays in place. */
  releaseRun(input: RestoreRunGrant): Promise<boolean>;
}

type RestoreBindingRun = Pick<
  IConversation,
  | 'conversationId'
  | 'codeEnvironmentMode'
  | 'codeWorkspaces'
  | 'codeAttachmentEpoch'
  | 'codeEnvironmentRevision'
  | 'codeRestoredLane'
  | 'codeRestoreEvidencePin'
>;
