import { isRestoreTarget, physicalLane } from '@librechat/data-schemas';
import type {
  RestoreAdmissionStore,
  AdmissionSnapshot,
  AdmissionGrant,
  RestoreReceipt,
  RestoreIntent,
  ManagedLane,
} from '@librechat/data-schemas';

interface Request {
  source: AdmissionSnapshot;
  intent: RestoreIntent;
}

interface Operation extends Request {
  id: string;
}

/** A final rejection must be durable and fence any late submit of the same ID. */
type BridgeResult =
  | { state: 'unknown' }
  | { state: 'rejected'; operation: Operation }
  | { state: 'restored'; operation: Operation; target: ManagedLane };

export type AdmissionResult =
  | { state: 'denied' | 'blocked' | 'conflict' | 'pending' }
  | { state: 'attached' | 'not_attached' | 'rejected' };

interface Ports<Context> {
  store: RestoreAdmissionStore;
  /** Verify opaque host authority for the exact scope, frozen request and, on recovery, operation. */
  authorized(context: Context, request: Request, operation?: string): Promise<boolean>;
  idle(source: AdmissionSnapshot): Promise<boolean>;
  drained(grant: AdmissionGrant): Promise<boolean>;
  bridge: {
    start(context: Context, operation: Operation): Promise<BridgeResult>;
    status(context: Context, operation: Operation): Promise<BridgeResult>;
  };
}

export interface RestoreAdmission<Context> {
  claimRun(source: AdmissionSnapshot): Promise<AdmissionGrant | null>;
  releaseRun(grant: AdmissionGrant): Promise<boolean>;
  restore(context: Context, request: Request): Promise<AdmissionResult>;
  reconcile(context: Context, request: Request): Promise<AdmissionResult>;
}

function sameRequest(left: Request, right: Request): boolean {
  const a = left.source;
  const b = right.source;
  return (
    a.row === b.row &&
    a.conversation === b.conversation &&
    a.user === b.user &&
    a.tenant === b.tenant &&
    a.selection === b.selection &&
    a.epoch === b.epoch &&
    a.revision === b.revision &&
    a.fence === b.fence &&
    physicalLane(a.tenant, a.lane) === physicalLane(b.tenant, b.lane) &&
    left.intent.key === right.intent.key &&
    left.intent.authority === right.intent.authority &&
    left.intent.selector === right.intent.selector
  );
}

function equivalent(receipt: RestoreReceipt, request: Request): boolean {
  return sameRequest({ source: receipt.grant.source, intent: receipt.intent }, request);
}

/** The caller resolves run targets before calling this dark primitive; a null grant admits no work. */
export function createRestoreAdmission<Context>(ports: Ports<Context>): RestoreAdmission<Context> {
  const { store } = ports;

  async function observed(
    context: Context,
    request: Request,
    missing: 'blocked' | 'pending',
  ): Promise<AdmissionResult> {
    try {
      const receipt = await store.receipt(request.source, request.intent.key);
      if (receipt == null) return { state: missing };
      if (!equivalent(receipt, request)) return { state: 'conflict' };
      if (!(await ports.authorized(context, request, receipt.grant.token)))
        return { state: 'denied' };
      return { state: receipt.outcome };
    } catch {
      return { state: 'pending' };
    }
  }

  async function advance(
    context: Context,
    request: Request,
    grant: AdmissionGrant,
    mode: 'start' | 'status',
  ): Promise<AdmissionResult> {
    const operation: Operation = { source: grant.source, intent: request.intent, id: grant.token };
    try {
      if (!(await ports.authorized(context, request, operation.id))) return { state: 'denied' };
      const result = await ports.bridge[mode](context, structuredClone(operation));
      if (
        (result.state !== 'restored' && result.state !== 'rejected') ||
        result.operation?.id !== operation.id ||
        !sameRequest(result.operation, operation)
      ) {
        return { state: 'pending' };
      }
      if (result.state === 'restored' && !isRestoreTarget(grant.source.lane, result.target)) {
        return { state: 'pending' };
      }
      if (!(await ports.authorized(context, request, operation.id))) return { state: 'denied' };
      await store.settle(grant, result.state === 'rejected' ? 'rejected' : result.target);
    } catch {
      // An exception cannot distinguish no write from a committed write with a lost reply.
    }
    return observed(context, request, 'pending');
  }

  return {
    claimRun: (source) => store.claimRun(structuredClone(source)),
    async releaseRun(grant) {
      const frozen = structuredClone(grant);
      return frozen.kind === 'run' && (await ports.drained(frozen)) && store.releaseRun(frozen);
    },
    async restore(context, input) {
      const request = structuredClone(input);
      if (!(await ports.authorized(context, request))) return { state: 'denied' };
      if (!(await ports.idle(request.source))) return observed(context, request, 'blocked');
      let grant: AdmissionGrant | null;
      try {
        grant = await store.claimRestore(request.source, request.intent);
      } catch {
        return observed(context, request, 'pending');
      }
      if (grant == null) return observed(context, request, 'blocked');
      return advance(context, request, grant, 'start');
    },
    async reconcile(context, input) {
      const request = structuredClone(input);
      if (!(await ports.authorized(context, request))) return { state: 'denied' };
      let receipt: RestoreReceipt | null;
      try {
        receipt = await store.receipt(request.source, request.intent.key);
      } catch {
        return { state: 'pending' };
      }
      if (receipt == null) return { state: 'blocked' };
      if (!equivalent(receipt, request)) return { state: 'conflict' };
      if (receipt.outcome !== 'pending') {
        if (!(await ports.authorized(context, request, receipt.grant.token)))
          return { state: 'denied' };
        return { state: receipt.outcome };
      }
      return advance(context, request, receipt.grant, 'status');
    },
  };
}
