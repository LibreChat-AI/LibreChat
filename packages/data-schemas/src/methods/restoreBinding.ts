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
}

/** Incarnations in this contract are LibreChat route selectors, not worker-local directory keys. */
export interface RestoreBindingRequest {
  scope: RestoreBindingScope;
  selection: CodeWorkspaceSelection;
  expected: { revision: number | null; epoch: number | null; lane: ManagedLane };
  target: ManagedLane;
  intent: RestoreIntent;
}

export interface RestoreBindingGrant {
  token: string;
  request: RestoreBindingRequest;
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
    opaque(scope.tenantId) &&
    scope.tenantId !== SYSTEM_TENANT_ID &&
    !isReservedTenantId(scope.tenantId) &&
    getUserId() === scope.user &&
    getTenantId() === scope.tenantId
  );
}

function visible(scope: RestoreBindingScope): FilterQuery<IConversation> {
  return {
    ...buildRetentionVisibilityFilter<IConversation>(),
    user: scope.user,
    tenantId: scope.tenantId,
    conversationId: scope.conversationId,
    subagentThread: { $exists: false },
  };
}

function binding(request: RestoreBindingRequest): FilterQuery<IConversation> | null {
  const { scope, selection, expected, target, intent } = request;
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
    !/^[a-f0-9]{64}$/.test(target.incarnation) ||
    !isRestoreTarget(lane, target) ||
    !counter(revision, 2) ||
    !counter(epoch, 1) ||
    !opaque(intent.key) ||
    !opaque(intent.authority) ||
    !opaque(intent.selector)
  )
    return null;

  const original = conversationWorkspaceInstanceId(
    scope.user,
    scope.conversationId,
    selection.environmentId,
  );
  if (target.incarnation === original) return null;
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

export function restoreBindingFingerprint(request: RestoreBindingRequest): string {
  const { scope, selection, expected, target, intent } = request;
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.user,
        scope.tenantId,
        scope.conversationId,
        selection.environmentId,
        selection.workspaceId,
        selection.checkout,
        selection.agentIds,
        selection.additionalWorkspaceIds,
        expected.revision,
        expected.epoch,
        physicalLane(scope.tenantId, expected.lane),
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

/** Unwired Mongo contract. The dark admission collection cannot mint or consume this grant.
 * This is a binding fence, not a run lease: callers still owe mutual exclusion with active work. */
export function createRestoreBindingStore(
  mongoose: typeof import('mongoose'),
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
      const filter = binding(request);
      if (filter == null) return null;
      const token = randomUUID();
      const granted = await write(
        { ...filter, codeEnvironmentRevision: request.expected.revision ?? { $exists: false } },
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
      const filter = binding(request);
      if (filter == null || !opaque(token)) return false;
      return write(
        {
          ...filter,
          codeEnvironmentRevision: (request.expected.revision ?? 0) + 1,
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
      if (!opaque(token) || binding(request) == null) return false;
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
    async readForRun(input) {
      const scope = structuredClone(input);
      if (!owns(scope)) return null;
      return withoutMeiliIndexing(
        Conversation.findOneAndUpdate(
          visible(scope),
          { $inc: { codeEnvironmentRevision: 1 } },
          { ...options, new: true },
        ),
      )
        .select(
          'conversationId codeEnvironmentMode codeWorkspaces +codeAttachmentEpoch +codeRestoredLane',
        )
        .lean<RestoreBindingRun>();
    },
  };
}

export interface RestoreBindingStore {
  reserve(input: RestoreBindingRequest): Promise<RestoreBindingGrant | null>;
  replace(input: RestoreBindingGrant): Promise<boolean>;
  /** Evidence of a canonical binding write, never authority to release a worker fence. */
  isCommitted(input: RestoreBindingGrant): Promise<boolean>;
  readForRun(scope: RestoreBindingScope): Promise<RestoreBindingRun | null>;
}

type RestoreBindingRun = Pick<
  IConversation,
  | 'conversationId'
  | 'codeEnvironmentMode'
  | 'codeWorkspaces'
  | 'codeAttachmentEpoch'
  | 'codeRestoredLane'
>;
