import type { CodeExecutionContext } from '~/agents/execution';
import type { WorkspaceAdmissionOptions } from './workspace';
import type { ServerRequest } from '~/types';
import { WorkspaceToolHttpError, executeWorkspaceTool } from './workspace';
import { codeExecutionHeaders } from '~/agents/execution';
import { getCodeApiAuthHeaders } from '~/auth/codeapi';

export type ReadWorkspacePicture = (
  params: {
    file_path: string;
    workspace_id: string;
    workspace_instance_id?: string;
    linked_worktrees?: boolean;
    max_bytes: number;
    codeApiBaseUrl: string;
    executionProfile: CodeExecutionContext['executionProfile'];
    bridgeWorkerId?: string;
    req?: ServerRequest;
    signal?: AbortSignal;
    maxQueueWaitMs?: number;
    maxRequestTimeoutMs?: number;
    deadlineAtMs?: number;
  } & WorkspaceAdmissionOptions,
) => Promise<Buffer>;

/** Reads a picture from a workspace of an attached worker that announced `image`. */
export const readWorkspacePicture: ReadWorkspacePicture = async ({
  file_path,
  workspace_id,
  workspace_instance_id,
  linked_worktrees,
  max_bytes,
  codeApiBaseUrl,
  executionProfile,
  bridgeWorkerId,
  req,
  signal,
  maxQueueWaitMs,
  maxRequestTimeoutMs,
  maxRunTimeoutMs,
  admission,
  deadlineAtMs,
}) => {
  const result = await executeWorkspaceTool({
    baseURL: codeApiBaseUrl,
    linkedWorktrees: linked_worktrees,
    maxQueueWaitMs,
    codeApiMaxRetryWaitMs: req?.config?.endpoints?.agents?.codeApiMaxRetryWaitMs,
    maxRequestTimeoutMs,
    maxRunTimeoutMs,
    admission,
    deadlineAtMs,
    signal,
    /** Minted per admission attempt: a queued call outlives one token TTL. */
    authHeaders: async () => ({
      ...(await getCodeApiAuthHeaders(req, bridgeWorkerId)),
      ...codeExecutionHeaders({ executionProfile, bridgeWorkerId }),
    }),
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: workspace_id,
      ...(workspace_instance_id ? { workspaceInstanceId: workspace_instance_id } : {}),
      path: file_path,
      encoding: 'base64',
      maxBytes: max_bytes,
    },
  });
  if (!('encoding' in result)) {
    throw new WorkspaceToolHttpError('invalid');
  }
  return Buffer.from(result.content, 'base64');
};
