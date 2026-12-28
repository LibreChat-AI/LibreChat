import { logger } from '@librechat/data-schemas';
import { PermissionBits, ResourceType, hasPermissions } from 'librechat-data-provider';

type Stringable = string | { toString(): string };

export interface FileAccessAgent {
  _id?: Stringable;
  id?: string;
  author?: Stringable | null;
}

export interface AgentFileAccessDeps {
  getAgents: (filter: Record<string, unknown>) => Promise<FileAccessAgent[] | null | undefined>;
  getResourcePermissionsMap: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceIds: Stringable[];
  }) => Promise<Map<string, number>>;
}

export interface AgentFileAccessParams {
  userId: string;
  role?: string;
  fileId: string;
  fileOwner?: Stringable | null;
}

/**
 * The agents a user may view: those they authored, and those that grant them VIEW. The others'
 * permissions come from one batched ACL read. An agent without an author is never viewable.
 * Rejects when the permissions cannot be read.
 */
export async function filterViewableAgents<T extends FileAccessAgent>(
  user: { id: string; role?: string },
  agents: readonly T[],
  getResourcePermissionsMap: AgentFileAccessDeps['getResourcePermissionsMap'],
): Promise<T[]> {
  const isAuthor = (agent: T) => agent.author?.toString() === user.id;
  const resourceIds = agents.flatMap((agent) => {
    const resourceId = agent._id || agent.id;
    return resourceId && agent.author?.toString() && !isAuthor(agent) ? [resourceId] : [];
  });
  const permissions =
    resourceIds.length > 0
      ? await getResourcePermissionsMap({
          userId: user.id,
          role: user.role,
          resourceType: ResourceType.AGENT,
          resourceIds,
        })
      : new Map<string, number>();
  return agents.filter(
    (agent) =>
      isAuthor(agent) ||
      hasPermissions(
        permissions.get((agent._id || agent.id)?.toString() ?? '') ?? 0,
        PermissionBits.VIEW,
      ),
  );
}

/**
 * Whether a user reaches a file through an agent it is attached to: as the agent's author, or
 * with VIEW on the agent. Every attached agent's permissions come from one batched ACL read
 * rather than a principal lookup and ACL read per agent. Fails closed.
 */
export async function hasAgentBasedFileAccess(
  { userId, role, fileId, fileOwner }: AgentFileAccessParams,
  deps: AgentFileAccessDeps,
): Promise<boolean> {
  try {
    if (!fileOwner?.toString()) {
      return false;
    }

    const agentsWithFile = await deps.getAgents({
      $or: [
        { 'tool_resources.execute_code.file_ids': fileId },
        { 'tool_resources.file_search.file_ids': fileId },
        { 'tool_resources.image_edit.file_ids': fileId },
        { 'tool_resources.context.file_ids': fileId },
        { 'tool_resources.ocr.file_ids': fileId },
      ],
    });
    if (!agentsWithFile || agentsWithFile.length === 0) {
      return false;
    }

    const viewer = { id: userId.toString(), role };
    const authored = agentsWithFile.find((agent) => agent.author?.toString() === viewer.id);
    if (authored) {
      logger.debug(`[fileAccess] User is author of agent ${authored.id}`);
      return true;
    }

    let viewable: FileAccessAgent | undefined;
    try {
      [viewable] = await filterViewableAgents(
        viewer,
        agentsWithFile,
        deps.getResourcePermissionsMap,
      );
    } catch (permissionError) {
      logger.warn(
        '[fileAccess] Permission check failed for attached agents:',
        permissionError instanceof Error ? permissionError.message : String(permissionError),
      );
      return false;
    }
    if (!viewable) {
      return false;
    }
    logger.debug(`[fileAccess] User ${userId} has VIEW permissions on agent ${viewable.id}`);
    return true;
  } catch (error) {
    logger.error('[fileAccess] Error checking agent-based access:', error);
    return false;
  }
}

export interface FileViewer {
  id: string;
  role?: string;
  tenantId?: Stringable | null;
}

export interface ReadableFile {
  file_id: string;
  user?: Stringable | null;
  tenantId?: Stringable | null;
}

/**
 * Whether a user may read a stored file: one in their tenant that they own or reach through an
 * agent. Files saved before tenants existed carry none and are governed by the other two rules.
 */
export async function canReadFile(
  viewer: FileViewer,
  file: ReadableFile,
  deps: AgentFileAccessDeps,
): Promise<boolean> {
  const tenantId = file.tenantId?.toString();
  if (tenantId && tenantId !== viewer.tenantId?.toString()) {
    logger.warn(`[fileAccess] User ${viewer.id} denied cross-tenant access to ${file.file_id}`);
    return false;
  }
  if (file.user?.toString() === viewer.id) {
    return true;
  }
  return hasAgentBasedFileAccess(
    { userId: viewer.id, role: viewer.role, fileId: file.file_id, fileOwner: file.user },
    deps,
  );
}
