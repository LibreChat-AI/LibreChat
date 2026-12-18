import { Types } from 'mongoose';
import { FileContext, CHANNEL_ARTIFACT_FILES_HARD_MAX } from 'librechat-data-provider';
import type {
  ResponseArtifactFile,
  ResponseArtifactQuery,
  RunArtifactRunScope,
} from '~/types/file';
import { getTenantId, isReservedTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { SERVER_AUTHORED_MESSAGE_FILTER } from '~/utils/authored';

const OBJECT_ID_HEX = /^[a-f0-9]{24}$/i;
const CODE_OUTPUT_SHA256 = /^[a-f0-9]{64}$/;

const FILE_PROJECTION = {
  _id: 0,
  file_id: 1,
  user: 1,
  tenantId: 1,
  conversationId: 1,
  filename: 1,
  filepath: 1,
  storageKey: 1,
  storageRegion: 1,
  bytes: 1,
  type: 1,
  source: 1,
  expiredAt: 1,
  expiresAt: 1,
  'metadata.codeOutput.sha256': 1,
} as const;

type AttachmentVersion = {
  fileId: string;
  sha256: string;
};

type RawArtifactFile = Omit<ResponseArtifactFile, 'user' | 'sha256'> & {
  user: Types.ObjectId | string;
  metadata?: { codeOutput?: { sha256?: string } };
};

function attachmentVersions(
  attachments: unknown,
  runId: string,
  fileId?: string,
): AttachmentVersion[] {
  if (!Array.isArray(attachments)) return [];
  const seen = new Set<string>();
  const versions: AttachmentVersion[] = [];
  for (const attachment of attachments) {
    if (attachment == null || typeof attachment !== 'object') continue;
    const candidate = attachment as {
      file_id?: unknown;
      metadata?: { codeOutput?: { messageId?: unknown; sha256?: unknown } };
    };
    if (typeof candidate.file_id !== 'string' || !candidate.file_id) continue;
    if (fileId != null && candidate.file_id !== fileId) continue;
    const output = candidate.metadata?.codeOutput;
    if (
      output == null ||
      typeof output !== 'object' ||
      output.messageId !== runId ||
      typeof output.sha256 !== 'string' ||
      !CODE_OUTPUT_SHA256.test(output.sha256)
    ) {
      continue;
    }
    const key = `${candidate.file_id}\0${output.sha256}`;
    if (seen.has(key)) continue;
    seen.add(key);
    versions.push({ fileId: candidate.file_id, sha256: output.sha256 });
  }
  return versions;
}

function toArtifactFile(file: RawArtifactFile): ResponseArtifactFile {
  const { metadata, user, ...rest } = file;
  const sha256 = metadata?.codeOutput?.sha256;
  return {
    ...rest,
    user: String(user),
    ...(sha256 !== undefined ? { sha256 } : {}),
  };
}

/** Null denotes an absent/expired owned response; query failures remain operational errors. */
export async function readResponseArtifactCatalog(
  mongoose: typeof import('mongoose'),
  scope: RunArtifactRunScope,
  query: ResponseArtifactQuery,
): Promise<ResponseArtifactFile[] | null> {
  if (
    [scope.userId, scope.conversationId, scope.runId].some(
      (value) => typeof value !== 'string' || !value.trim(),
    )
  )
    throw new TypeError('A complete response artifact scope is required');
  if (!['list', 'file', 'authorize'].includes(query.kind))
    throw new TypeError('Invalid response artifact query');
  const tenantId = scope.tenantId ?? undefined;
  const current = getTenantId();
  if (
    (tenantId != null &&
      (!tenantId.trim() || isReservedTenantId(tenantId) || tenantId === SYSTEM_TENANT_ID)) ||
    (current && current !== SYSTEM_TENANT_ID && current !== tenantId)
  )
    throw new TypeError('Response artifact tenant does not match authenticated scope');
  if (
    query.kind === 'list' &&
    (!Number.isSafeInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > CHANNEL_ARTIFACT_FILES_HARD_MAX + 1)
  )
    throw new TypeError('Invalid response artifact page size');
  if (query.kind === 'file' && (typeof query.fileId !== 'string' || !query.fileId))
    throw new TypeError('A response artifact file ID is required');
  const now = new Date();
  const partition = tenantId ?? { $in: [null, ''] };
  const expiry = { $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] };
  const message = {
    user: scope.userId,
    tenantId: partition,
    conversationId: scope.conversationId,
    messageId: scope.runId,
    ...SERVER_AUTHORED_MESSAGE_FILTER,
    ...expiry,
  };
  const Message = mongoose.model('Message');
  if (query.kind === 'authorize') return (await Message.exists(message)) ? [] : null;
  // Two queries instead of a correlated `$lookup` so Amazon DocumentDB 5.0 accepts the read.
  const response = await Message.findOne(message)
    .select({ _id: 0, attachments: 1 })
    .lean<{ attachments?: unknown } | null>();
  if (!response) return null;
  const users: Array<string | Types.ObjectId> = [scope.userId];
  if (OBJECT_ID_HEX.test(scope.userId)) users.push(new Types.ObjectId(scope.userId));
  const versions = attachmentVersions(
    response.attachments,
    scope.runId,
    query.kind === 'file' ? query.fileId : undefined,
  );
  const runArtifactBranch = {
    context: FileContext.run_artifact,
    'metadata.runFile.runId': scope.runId,
  };
  const sourceFilter =
    versions.length === 0
      ? runArtifactBranch
      : {
          $or: [
            runArtifactBranch,
            ...versions.map(({ fileId, sha256 }) => ({
              context: { $in: [FileContext.execute_code, FileContext.execute_code_snapshot] },
              file_id: fileId,
              'metadata.codeOutput.messageId': scope.runId,
              'metadata.codeOutput.sha256': sha256,
            })),
          ],
        };
  const File = mongoose.model('File');
  // Single-collection aggregate avoids Mongoose's ObjectId cast on `user` so both
  // ObjectId and string-stored owners match while staying DocumentDB-compatible.
  const files = await File.aggregate<RawArtifactFile>([
    {
      $match: {
        user: { $in: users },
        tenantId: partition,
        conversationId: scope.conversationId,
        ...(query.kind === 'file' ? { file_id: query.fileId } : {}),
        $and: [expiry, { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }, sourceFilter],
      },
    },
    { $sort: { createdAt: 1, file_id: 1 } },
    { $limit: query.kind === 'file' ? 1 : query.limit },
    { $project: FILE_PROJECTION },
  ]);
  return files.map(toArtifactFile);
}
