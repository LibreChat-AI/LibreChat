import { SYSTEM_TENANT_ID, isReservedTenantId } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';

type Scope = { user: string; tenantId?: string; conversationId: string };

type Binding = {
  environmentId: string;
  workspaceId: string;
  controlPlaneId: string;
  workerId: string;
  pairingId: string;
  lane: string;
  epoch: number;
};

type Worker = Pick<Binding, 'environmentId' | 'controlPlaneId' | 'workerId' | 'pairingId'> & {
  owner: 'principal' | 'deployment';
  principal: { type: string; id: string };
  tenant: string;
};

type Context = { userId?: string; tenantId?: string };

type Signing = {
  tenant: (req: ServerRequest) => string;
  /** A signed worker-scoped bearer only. Never return a static credential. */
  bearer: (req: ServerRequest, workerId: string) => Promise<string | undefined>;
};

interface RestoreAuthorizationDeps {
  strictTenantIsolation: boolean;
  getContext: () => Context | undefined;
  /** Null when signed Code API authentication is disabled. */
  signing: Signing | null;
  /** Read only the exact visible owner chat in this partition, excluding aliases and child chats.
   * Null means no such chat; a row without a binding means no attested source was selected. */
  readOwnedChat: (scope: Scope) => Promise<{ binding?: Binding } | null>;
  /** Return live, non-fallback pairing evidence only after both effective and deployment policy
   * permit restore. Static workers, generic ACLs and accessible registry summaries are not proof. */
  resolveWorker: (scope: Scope, binding: Binding) => Promise<Worker | null>;
}

type Result =
  | { state: 'not_found' | 'unavailable' }
  | { state: 'authorized'; scope: Scope; binding: Binding; authorization: string };

function owner(
  req: ServerRequest,
  conversationId: string,
  context: Context | undefined,
  strict: boolean,
): Scope | null {
  if (req.authStrategy !== 'jwt' && req.authStrategy !== 'openidJwt') return null;
  const user = req.user?.id;
  const tenantId = req.user?.tenantId || undefined;
  if (
    !user?.trim() ||
    !conversationId ||
    context?.userId !== user ||
    (context.tenantId || undefined) !== tenantId ||
    (tenantId != null && tenantId.trim() !== tenantId) ||
    tenantId === SYSTEM_TENANT_ID ||
    isReservedTenantId(tenantId) ||
    (!tenantId && strict)
  ) {
    return null;
  }
  return { user, tenantId, conversationId };
}

function opaque(value: string): boolean {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 512;
}

function valid(binding: Binding): boolean {
  return (
    opaque(binding.environmentId) &&
    opaque(binding.workspaceId) &&
    opaque(binding.controlPlaneId) &&
    opaque(binding.workerId) &&
    opaque(binding.pairingId) &&
    opaque(binding.lane) &&
    Number.isSafeInteger(binding.epoch) &&
    binding.epoch >= 0
  );
}

/** Unwired authorization only. This does not attest a source or reserve a restore, and must not
 * be treated as a lease: a future caller must revalidate and fence admission before committing. */
export function createRestoreAuthorization({
  readOwnedChat,
  resolveWorker,
  strictTenantIsolation,
  getContext,
  signing,
}: RestoreAuthorizationDeps) {
  return async (req: ServerRequest, conversationId: string): Promise<Result> => {
    const scope = owner(req, conversationId, getContext(), strictTenantIsolation);
    if (!scope) return { state: 'not_found' };
    const chat = await readOwnedChat(scope);
    if (!chat) return { state: 'not_found' };
    const binding = chat.binding;
    if (!binding || !valid(binding) || signing == null) {
      return { state: 'unavailable' };
    }
    const tenant = signing.tenant(req);
    const worker = await resolveWorker(scope, binding);
    if (
      worker?.owner !== 'principal' ||
      worker.principal?.type !== 'user' ||
      worker.principal.id !== scope.user ||
      worker.tenant !== tenant ||
      worker.environmentId !== binding.environmentId ||
      worker.controlPlaneId !== binding.controlPlaneId ||
      worker.workerId !== binding.workerId ||
      worker.pairingId !== binding.pairingId
    ) {
      return { state: 'unavailable' };
    }
    const authorization = await signing.bearer(req, binding.workerId);
    return authorization
      ? { state: 'authorized', scope, binding, authorization }
      : { state: 'unavailable' };
  };
}
