import { createHash, randomUUID } from 'node:crypto';
import { isCodeWorkspaceSelection } from 'librechat-data-provider';
import type { CodeWorkspaceSelection } from 'librechat-data-provider';
import type { QueryFilter, Model, UpdateQuery } from 'mongoose';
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

export interface RestoreRunRequest extends BindingRequest {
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

function visible(scope: RestoreBindingScope): QueryFilter<IConversation> {
  return {
    ...buildRetentionVisibilityFilter<IConversation>(),
    _id: scope.row,
    user: scope.user,
    tenantId: scope.tenantId,
    conversationId: scope.conversationId,
    subagentThread: { $exists: false },
  };
}

function binding(request: BindingRequest): QueryFilter<IConversation> | null {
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
    ...visible(scope),
    codeEnvironmentMode: 'attached',
    codeWorkspaces: [selection],
    codeAttachmentEpoch: epoch ?? { $exists: false },
    ...(original === lane.incarnation ? { codeRestoredLane: { $exists: false } } : previous),
  };
}

function restoreFilter(request: RestoreBindingRequest): QueryFilter<IConversation> | null {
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
  return createHash('sha256')
    .update(JSON.stringify([identity(request), request.executionId]))
    .digest('hex');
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

function commitDigest(token: string, request: RestoreBindingRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([token, restoreBindingFingerprint(request)]))
    .digest('hex');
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
  async function write(filter: QueryFilter<IConversation>, update: UpdateQuery<IConversation>) {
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
    async replace(input: RestoreBindingGrant): Promise<boolean> {
      const { token, request } = structuredClone(input);
      const filter = restoreFilter(request);
      if (filter == null || !opaque(token)) return false;
      return write(
        {
          ...filter,
          codeEnvironmentRevision: (request.expected.revision ?? 0) + 1,
          codeRunGrant: { $exists: false },
          'codeRestoreGrant.token': token,
          'codeRestoreGrant.fingerprint': restoreBindingFingerprint(request),
        },
        {
          $set: {
            codeRestoredLane: { ...request.target, environmentId: request.selection.environmentId },
            codeRestoreCommit: commitDigest(token, request),
          },
          $unset: { codeRestoreGrant: 1, laneGit: 1 },
          $inc: { codeEnvironmentRevision: 1, codeAttachmentEpoch: 1 },
        },
      );
    },
    async isCommitted(input: RestoreBindingGrant): Promise<boolean> {
      const { token, request } = structuredClone(input);
      if (!opaque(token) || restoreFilter(request) == null) return false;
      const { scope, selection, target, expected } = request;
      const found = await Conversation.exists({
        ...visible(scope),
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [selection],
        codeAttachmentEpoch: (expected.epoch ?? 0) + 1,
        codeRestoreCommit: commitDigest(token, request),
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
      const filter = binding(request);
      if (filter == null || !opaque(request.executionId)) return null;
      const token = randomUUID();
      const snapshot = await withoutMeiliIndexing(
        Conversation.findOneAndUpdate(
          {
            ...filter,
            codeEnvironmentRevision: request.expected.revision ?? { $exists: false },
            codeRestoreGrant: { $exists: false },
            codeRunGrant: { $exists: false },
          },
          {
            $set: { codeRunGrant: { token, fingerprint: runFingerprint(request) } },
            $inc: { codeEnvironmentRevision: 1 },
          },
          { ...options, returnDocument: 'after' },
        ),
      )
        .select(
          '-_id conversationId codeEnvironmentMode codeWorkspaces +codeAttachmentEpoch +codeRestoredLane +codeEnvironmentRevision',
        )
        .lean<RestoreBindingRun>();
      return snapshot == null ? null : { grant: { token, request }, binding: snapshot };
    },
    async releaseRun(input) {
      if (verifyRunDrain == null) return false;
      const grant = structuredClone(input);
      const { token, request } = grant;
      const filter = binding(request);
      if (filter == null || !opaque(token) || !opaque(request.executionId)) return false;
      const fingerprint = runFingerprint(request);
      const evidence = await verifyRunDrain(structuredClone(grant));
      if (
        evidence?.state !== 'drained' ||
        evidence.grant.token !== token ||
        runFingerprint(evidence.grant.request) !== fingerprint
      )
        return false;
      // The fingerprint includes the acquisition revision; legacy run reads can bump the
      // row revision but cannot replace this holder. Neither elapsed time nor a miss releases it.
      return write(
        { ...filter, 'codeRunGrant.token': token, 'codeRunGrant.fingerprint': fingerprint },
        { $unset: { codeRunGrant: 1 } },
      );
    },
  };
}

export interface RestoreBindingStore {
  reserve(input: RestoreBindingRequest): Promise<RestoreBindingGrant | null>;
  replace(input: RestoreBindingGrant): Promise<boolean>;
  /** Evidence of a canonical binding write, never authority to release a worker fence. */
  isCommitted(input: RestoreBindingGrant): Promise<boolean>;
  /** A miss or lost write reply never authorizes execution. Only the original winner gets a grant. */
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
>;
