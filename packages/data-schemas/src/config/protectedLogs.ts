import { AsyncLocalStorage } from 'node:async_hooks';
import { decideDestinationWrite } from 'librechat-data-provider';

interface TelemetryScope {
  readonly tenantId?: string;
}

// Independent of database tenant context: a nested runAsSystem must not reopen logs.
const scopes = new AsyncLocalStorage<TelemetryScope | undefined>();

export function withProtectedTelemetryScope<T>(scope: TelemetryScope | undefined, run: () => T): T {
  return scopes.run(scope, run);
}

export function getProtectedTelemetryScope(): TelemetryScope | undefined {
  return scopes.getStore();
}

export function allowsLogWrite(): boolean {
  const scope = scopes.getStore();
  if (scope == null) {
    return true;
  }

  // The shared logger has no authorized protected projection or route. In particular,
  // record fields (including audit or tenant labels) cannot supply that authorization.
  const decision = decideDestinationWrite({
    destination: 'logs',
    scope: 'central',
    binding: { tenantId: scope.tenantId ?? '', scopeId: '', writeId: '' },
    source: 'system_metadata',
    payload: 'safe_metadata',
  });
  return decision.ok;
}
