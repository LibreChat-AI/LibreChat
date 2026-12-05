import { conversationWorkspaceInstanceId } from '@librechat/data-schemas';
import type {
  RestoreBindingScope,
  RestoreBindingStore,
  RestoreRunAdmission,
  RestoreRunRequest,
} from '@librechat/data-schemas';

type Lane = RestoreRunRequest['expected']['lane'];
type Observation = RestoreRunAdmission['binding'];

/** Dark pre-I/O contract. The caller supplies a single owner-scoped persisted observation
 * and a trusted original pairing for an enrolled row. Neither is taken from a saved or
 * submitted selector. Null means no grant: stop the attempt, never fall back. A winner
 * keeps the exact grant; initializer failure, cancellation and SSE completion do not prove drain. */
export async function admitRestoreBindingRun({
  store,
  scope,
  observation,
  original,
  executionId,
}: {
  store: Pick<RestoreBindingStore, 'claimRun'>;
  scope: RestoreBindingScope;
  observation: Observation | null;
  original: Omit<Lane, 'incarnation'>;
  executionId: string;
}): Promise<RestoreRunAdmission | null> {
  const selection = observation?.codeWorkspaces?.[0];
  const restored = observation?.codeRestoredLane;
  if (
    observation?.conversationId !== scope.conversationId ||
    observation.codeEnvironmentMode !== 'attached' ||
    observation.codeWorkspaces?.length !== 1 ||
    selection?.checkout !== 'isolated' ||
    selection.agentIds != null ||
    selection.additionalWorkspaceIds != null ||
    (restored != null && restored.environmentId !== selection.environmentId)
  ) {
    return null;
  }
  const lane = restored ?? {
    ...original,
    incarnation: conversationWorkspaceInstanceId(
      scope.user,
      scope.conversationId,
      selection.environmentId,
    ),
  };
  return store.claimRun({
    scope,
    selection,
    expected: {
      revision: observation.codeEnvironmentRevision ?? null,
      epoch: observation.codeAttachmentEpoch ?? null,
      lane,
      ...(restored == null ? {} : { evidencePin: observation.codeRestoreEvidencePin }),
    },
    executionId,
  });
}
