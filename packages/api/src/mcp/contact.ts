import { ResourceType } from 'librechat-data-provider';
import type { MCPServerOwnerContact } from 'librechat-data-provider';
import type { AgentOwnerContactSource } from '~/agents/contact';
import type { RedactedServerConfig } from '~/mcp/utils';
import type { ParsedServerConfig } from '~/mcp/types';
import { hasSupportContact, resolveAgentOwnerContact } from '~/agents/contact';
import { redactAllServerSecrets } from '~/mcp/utils';

type MCPContactConfig = Pick<ParsedServerConfig, 'dbId' | 'author' | 'support_contact'>;

/** An id as the database hands it over: an ObjectId, or its stringified form. */
type IdLike = string | { toString(): string } | null | undefined;

export type MCPOwnerContactUser = AgentOwnerContactSource & { _id?: IdLike };

/**
 * What the owner lookup needs, supplied by the caller so this module stays independent of
 * the app's connection and of Mongoose itself.
 */
export interface MCPOwnerContactDeps {
  /** `interface.mcpServers.contacts`: when off, no lookup runs and no owner contact is returned. */
  enabled?: boolean;
  /** Earliest owner principal per resource id, keyed by stringified resource id. */
  getFirstOwnerIdsByResource: (
    resourceType: string,
    resourceIds: string[],
  ) => Promise<Map<string, string>>;
  findOwnerContactUsers: (ownerIds: string[]) => Promise<MCPOwnerContactUser[]>;
  logger: Pick<Console, 'warn'>;
}

/**
 * Resolves the display-only owner contact of each DB-backed MCP server that has no support
 * contact of its own. Operator-managed (YAML) servers have no owner and are skipped. Only a
 * display name is returned, never the owner's email. A failed lookup logs and leaves the
 * affected servers without an owner contact, so the server list stays available.
 */
export async function resolveMCPServerOwnerContacts(
  servers: Record<string, MCPContactConfig>,
  deps: MCPOwnerContactDeps,
): Promise<Map<string, MCPServerOwnerContact>> {
  const contacts = new Map<string, MCPServerOwnerContact>();
  if (deps.enabled !== true) {
    return contacts;
  }

  const candidates = Object.entries(servers).filter(
    ([, config]) => config.dbId != null && !hasSupportContact(config),
  );
  if (candidates.length === 0) {
    return contacts;
  }

  let ownerIdsByResource = new Map<string, string>();
  try {
    ownerIdsByResource = await deps.getFirstOwnerIdsByResource(
      ResourceType.MCPSERVER,
      candidates.map(([, config]) => config.dbId as string),
    );
  } catch (error) {
    deps.logger.warn('[MCP] Failed to resolve MCP server owner ACL entries', error);
  }

  const ownerIdsByServer = new Map<string, string>();
  for (const [serverName, config] of candidates) {
    const ownerId = ownerIdsByResource.get(config.dbId as string) ?? config.author;
    if (ownerId) {
      ownerIdsByServer.set(serverName, ownerId);
    }
  }
  if (ownerIdsByServer.size === 0) {
    return contacts;
  }

  const ownersById = new Map<string, MCPOwnerContactUser>();
  try {
    const users = await deps.findOwnerContactUsers([...new Set(ownerIdsByServer.values())]);
    for (const user of users) {
      const id = user?._id?.toString();
      if (id) {
        ownersById.set(id, user);
      }
    }
  } catch (error) {
    deps.logger.warn('[MCP] Failed to resolve MCP server owner users', error);
  }

  for (const [serverName, ownerId] of ownerIdsByServer) {
    const contact = resolveAgentOwnerContact({}, ownersById.get(ownerId) ?? null);
    if (contact) {
      contacts.set(serverName, contact);
    }
  }
  return contacts;
}

/** Sets each resolved owner contact on its server in an already-redacted list response. */
export function attachMCPServerOwnerContacts<T extends { owner_contact?: MCPServerOwnerContact }>(
  response: Record<string, T>,
  contacts: Map<string, MCPServerOwnerContact>,
): Record<string, T> {
  for (const [serverName, contact] of contacts) {
    const server = response[serverName];
    if (server) {
      server.owner_contact = contact;
    }
  }
  return response;
}

export type MCPServerListEntry = RedactedServerConfig & { owner_contact?: MCPServerOwnerContact };

export interface MCPServerListDeps extends MCPOwnerContactDeps {
  /** Which servers the requesting user may edit, keyed by server name. */
  computeCanEdit: (
    servers: Record<string, ParsedServerConfig>,
  ) => Promise<ReadonlyMap<string, boolean>>;
}

/**
 * Builds the `GET /api/mcp/servers` response: redacts each server for the requesting user
 * and, when contacts are enabled, adds the owner fallback contact. The edit-permission
 * check and the owner lookup run in parallel.
 */
export async function listMCPServers(
  servers: Record<string, ParsedServerConfig>,
  deps: MCPServerListDeps,
): Promise<Record<string, MCPServerListEntry>> {
  const { computeCanEdit, ...contactDeps } = deps;
  const [canEditByServer, contacts] = await Promise.all([
    computeCanEdit(servers),
    resolveMCPServerOwnerContacts(servers, contactDeps),
  ]);
  const response: Record<string, MCPServerListEntry> = redactAllServerSecrets(servers, {
    canEditByServer,
  });
  return attachMCPServerOwnerContacts(response, contacts);
}
