import { randomUUID } from 'node:crypto';
import { DEFAULT_WORKSPACE_RESTORE_RECEIPT_CAPACITY } from 'librechat-data-provider';
import type { Db, Filter, UpdateFilter } from 'mongodb';
import { collectionIndex } from '~/utils/retry';
import { createIndexGate } from '~/utils/gate';

export interface AdmissionScope {
  row: string;
  conversation: string;
  user: string;
  tenant: string;
}

export interface ManagedLane {
  controlPlane: string;
  worker: string;
  pairing: string;
  checkout: string;
  incarnation: string;
}

export interface AdmissionSnapshot extends AdmissionScope {
  lane: ManagedLane;
  selection: string;
  epoch: number;
  revision: number;
  fence: number;
}

export interface RestoreIntent {
  key: string;
  authority: string;
  selector: string;
}

export interface AdmissionGrant {
  kind: 'run' | 'restore';
  token: string;
  source: AdmissionSnapshot;
}

export type RestoreOutcome = 'attached' | 'not_attached' | 'rejected';

export interface RestoreReceipt {
  grant: AdmissionGrant;
  intent: RestoreIntent;
  outcome: 'pending' | RestoreOutcome;
  target?: ManagedLane;
}

interface Row extends Omit<AdmissionSnapshot, 'row'> {
  _id: string;
  physical: string;
  topLevel: boolean;
  hidden: boolean;
  expiresAt?: Date;
  holder?: Pick<AdmissionGrant, 'kind' | 'token'>;
  receipts: RestoreReceipt[];
  laneGit?: object;
}

export interface RestoreAdmissionStore {
  claimRun(source: AdmissionSnapshot): Promise<AdmissionGrant | null>;
  claimRestore(source: AdmissionSnapshot, intent: RestoreIntent): Promise<AdmissionGrant | null>;
  releaseRun(grant: AdmissionGrant): Promise<boolean>;
  receipt(scope: AdmissionScope, key: string): Promise<RestoreReceipt | null>;
  settle(grant: AdmissionGrant, result: 'rejected' | ManagedLane): Promise<boolean>;
}

const writes = { writeConcern: { w: 'majority' as const } };
const admissionIndexGates = new WeakMap<Db, ReturnType<typeof createIndexGate>>();

export function physicalLane(tenant: string, lane: ManagedLane): string {
  return JSON.stringify([
    lane.controlPlane,
    tenant,
    lane.worker,
    lane.pairing,
    lane.checkout,
    lane.incarnation,
  ]);
}

export function isRestoreTarget(source: ManagedLane, target: ManagedLane): boolean {
  return (
    target.controlPlane === source.controlPlane &&
    target.worker === source.worker &&
    target.pairing === source.pairing &&
    target.checkout === source.checkout &&
    typeof target.incarnation === 'string' &&
    target.incarnation.length > 0 &&
    target.incarnation !== source.incarnation
  );
}

function visible(scope: AdmissionScope): Filter<Row> {
  return {
    _id: scope.row,
    conversation: scope.conversation,
    user: scope.user,
    tenant: scope.tenant,
    topLevel: true,
    hidden: false,
    $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }],
  };
}

function snapshot(source: AdmissionSnapshot): Filter<Row> {
  return {
    physical: physicalLane(source.tenant, source.lane),
    selection: source.selection,
    epoch: source.epoch,
    revision: source.revision,
  };
}

function held(grant: AdmissionGrant): Filter<Row> {
  return {
    ...visible(grant.source),
    'holder.kind': grant.kind,
    'holder.token': grant.token,
    fence: grant.source.fence + 1,
  };
}

/** Dark, isolated binding rows only. Do not seed these from chats or use them as production authority. */
export async function createRestoreAdmissionStore(
  db: Db,
  { capacity = DEFAULT_WORKSPACE_RESTORE_RECEIPT_CAPACITY }: { capacity?: number } = {},
): Promise<RestoreAdmissionStore> {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256) {
    throw new RangeError('Restore receipt capacity must be an integer from 1 through 256');
  }
  const rows = db.collection<Row>('workspace_restore_admission');
  /** Admission rests on both being unique, so no store is handed out without them. */
  const ensureIndexes =
    admissionIndexGates.get(db) ??
    createIndexGate(() => [
      collectionIndex(
        'workspace_restore_admission.physical_1',
        () => rows,
        { physical: 1 },
        { unique: true },
      ),
      collectionIndex(
        'workspace_restore_admission.tenant_1_user_1_conversation_1',
        () => rows,
        { tenant: 1, user: 1, conversation: 1 },
        { unique: true },
      ),
    ]);
  admissionIndexGates.set(db, ensureIndexes);
  await ensureIndexes();

  async function claim(
    source: AdmissionSnapshot,
    intent?: RestoreIntent,
  ): Promise<AdmissionGrant | null> {
    const kind = intent ? 'restore' : 'run';
    const token = randomUUID();
    const grant: AdmissionGrant = { kind, token, source };
    const update: UpdateFilter<Row> = { $set: { holder: { kind, token } }, $inc: { fence: 1 } };
    if (intent) {
      update.$push = { receipts: { grant, intent, outcome: 'pending' } };
    }
    const result = await rows.updateOne(
      {
        ...visible(source),
        ...snapshot(source),
        fence: source.fence,
        holder: { $exists: false },
        ...(intent && {
          'receipts.intent.key': { $ne: intent.key },
          [`receipts.${capacity - 1}`]: { $exists: false },
        }),
      },
      update,
      writes,
    );
    return result.modifiedCount === 1 ? grant : null;
  }

  return {
    claimRun: (source) => claim(source),
    claimRestore: (source, intent) => claim(source, intent),
    async releaseRun(grant) {
      if (grant.kind !== 'run') return false;
      const result = await rows.updateOne(
        { ...held(grant), ...snapshot(grant.source) },
        { $unset: { holder: '' } },
        writes,
      );
      return result.modifiedCount === 1;
    },
    async receipt(scope, key) {
      const row = await rows.findOne<Pick<Row, 'receipts'>>(
        { ...visible(scope), 'receipts.intent.key': key },
        {
          projection: { _id: 0, receipts: { $elemMatch: { 'intent.key': key } } },
          readConcern: { level: 'majority' },
          readPreference: 'primary',
        },
      );
      return row?.receipts[0] ?? null;
    },
    async settle(grant, result) {
      if (grant.kind !== 'restore') return false;
      const filter: Filter<Row> = {
        ...held(grant),
        receipts: {
          $elemMatch: {
            'grant.token': grant.token,
            'grant.source': grant.source,
            outcome: 'pending',
          },
        },
      };
      if (result !== 'rejected') {
        const physical = physicalLane(grant.source.tenant, result);
        if (!isRestoreTarget(grant.source.lane, result)) return false;
        const attached = await rows.updateOne(
          { ...filter, ...snapshot(grant.source) },
          {
            $set: {
              lane: result,
              physical,
              'receipts.$.outcome': 'attached',
              'receipts.$.target': result,
            },
            $inc: { revision: 1, epoch: 1 },
            $unset: { holder: '', laneGit: '' },
          },
          writes,
        );
        if (attached.modifiedCount === 1) return true;
      }
      const settled = await rows.updateOne(
        result === 'rejected' ? filter : { ...filter, $nor: [snapshot(grant.source)] },
        {
          $set: { 'receipts.$.outcome': result === 'rejected' ? 'rejected' : 'not_attached' },
          $unset: { holder: '' },
        },
        writes,
      );
      return settled.modifiedCount === 1;
    },
  };
}
