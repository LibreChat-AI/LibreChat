import type { FileEmbeddingRecovery } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

type RecoveryDeps = {
  connect: () => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  reconcile: (scope: FileEmbeddingRecovery) => Promise<boolean>;
  write: (message: string) => void;
  writeError: (message: string) => void;
};

const usage = [
  'Usage: npm run recover-file-embeddings -- <Mongo File _id> <user id> <tenant id or --no-tenant> --confirm-offline-vectors-absent',
  'Stop all LibreChat and RAG writers. In the backing vector store, verify every vector copy belonging to this exact File record is absent across all namespaces. Never delete another file’s vectors based on file_id alone. A scoped RAG /ids response is not sufficient.',
  'This command only reconciles the File record. Keep writers stopped and retry erasure with the delete-user CLI.',
].join('\n');

export async function runFileEmbeddingRecovery(
  args: string[],
  deps: RecoveryDeps,
): Promise<number> {
  const [recordId, userId, tenant, confirmation] = args;
  if (args.length === 1 && (recordId === '--help' || recordId === '-h')) {
    deps.write(usage);
    return 0;
  }
  const objectId = /^[a-f\d]{24}$/i;
  if (
    args.length !== 4 ||
    !objectId.test(recordId) ||
    !objectId.test(userId) ||
    !tenant.trim() ||
    confirmation !== '--confirm-offline-vectors-absent'
  ) {
    deps.writeError(usage);
    return 2;
  }

  try {
    await deps.connect();
    let recovered: boolean;
    try {
      recovered = await deps.reconcile({
        recordId,
        userId,
        tenantId: tenant === '--no-tenant' ? null : tenant,
      });
    } finally {
      await deps.disconnect();
    }
    if (!recovered) {
      deps.writeError('No matching embedded file without active storage claims');
      return 1;
    }
    deps.write('File embedding state reconciled. Retry account erasure.');
    return 0;
  } catch (error) {
    deps.writeError(JSON.stringify(getSafeErrorMetadata(error)));
    return 1;
  }
}
