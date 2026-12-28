import { nanoid } from 'nanoid';
import { Types } from 'mongoose';
import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  normalizeServerName,
} from 'librechat-data-provider';
import type { MCPOptions } from 'librechat-data-provider';
import type { Model, QueryFilter } from 'mongoose';
import type { MCPServerDocument } from '../types';
import { purgeUsage, purgeByTenant } from './usageScope';
import { runAsSystem } from '~/config/tenantContext';
import { permissionBitSupersets } from './aclEntry';
import { createListingMethods } from './listing';
import { createIndexGate } from '~/utils/gate';
import logger from '~/config/winston';

const NORMALIZED_LIMIT_DEFAULT = 20;
const MAX_CREATE_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 25;

/**
 * Helper to check if an error is a MongoDB duplicate key error.
 * Both MCPServer unique indexes represent raw or normalized server-name collisions,
 * so retrying name allocation is safe for either E11000 source.
 */
/** A duplicate key on the listing index, as opposed to a server name collision. */
function isListingDuplicate(error: unknown): boolean {
  if (!isDuplicateKeyError(error)) {
    return false;
  }
  const { keyPattern, message } = error as { keyPattern?: object; message?: string };
  return keyPattern ? 'listingId' in keyPattern : /listingId/.test(message ?? '');
}

function isDuplicateKeyError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error) {
    const mongoError = error as { code: number };
    return mongoError.code === 11000;
  }
  return false;
}

/**
 * Escapes special regex characters in a string so they are treated literally.
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Generates a URL-friendly server name from a title.
 * Converts to lowercase, replaces spaces with hyphens, removes special characters.
 */
function generateServerNameFromTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special chars except spaces and hyphens
    .replace(/\s+/g, '-') // Replace spaces with hyphens
    .replace(/-+/g, '-') // Remove consecutive hyphens
    .replace(/^-|-$/g, ''); // Trim leading/trailing hyphens

  return slug || 'mcp-server'; // Fallback if empty
}

export interface MCPServerDeps {
  /** Returns resource IDs solely owned by the given user. From createAclEntryMethods. */
  getSoleOwnedResourceIds: (
    userObjectId: Types.ObjectId,
    resourceTypes: ResourceType | ResourceType[],
  ) => Promise<Types.ObjectId[]>;
}

/** An MCP server removed with its owner's account. */
export interface MCPServerViewerEntry {
  principalType: string;
  principalId?: string;
}

/** A view-ACL principal as stored or as already read by a caller. */
export interface MCPServerViewerPrincipal {
  principalType: string;
  principalId?: { toString(): string } | string | null;
}

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

/** A page of user ids in ascending order: those after `after`, at most `limit`. */
export interface MCPAudiencePageQuery {
  after?: string;
  limit: number;
}

/** The ids that sort first across sorted lists, without repeats, up to `limit`. */
function firstIds(lists: string[][], limit: number): string[] {
  return [...new Set(lists.flat())].sort().slice(0, limit);
}

export interface ErasableMCPServer {
  id: string;
  serverName: string;
}

export function createMCPServerMethods(
  mongoose: typeof import('mongoose'),
  deps: MCPServerDeps,
): {
  createMCPServer: (data: {
    config: MCPOptions;
    author: string | Types.ObjectId;
    reservedServerNames?: Iterable<string>;
    listingId?: string | Types.ObjectId;
  }) => Promise<MCPServerDocument>;
  findMCPServerByServerName: (serverName: string) => Promise<MCPServerDocument | null>;
  findMCPServerByObjectId: (_id: string | Types.ObjectId) => Promise<MCPServerDocument | null>;
  /** The marketplace-owned server of a listing, by the `listingId` it was created for. */
  findMCPServerByListingId: (
    listingId: string,
    options?: { primary?: boolean },
  ) => Promise<MCPServerDocument | null>;
  getListMCPServersByIds: ({
    ids,
    otherParams,
    limit,
    after,
  }: {
    ids?: Types.ObjectId[];
    otherParams?: QueryFilter<MCPServerDocument>;
    limit?: number | null;
    after?: string | null;
  }) => Promise<{
    data: MCPServerDocument[];
    has_more: boolean;
    after: string | null;
  }>;
  getListMCPServersByNames: ({ names }: { names: string[] }) => Promise<{
    data: MCPServerDocument[];
  }>;
  updateMCPServer: (
    serverName: string,
    updateData: { config?: MCPOptions },
  ) => Promise<MCPServerDocument | null>;
  replaceMCPServerConfig: (
    serverName: string,
    config: MCPOptions,
  ) => Promise<{ previous: MCPServerDocument; next: MCPServerDocument } | null>;
  deleteMCPServer: (serverName: string) => Promise<MCPServerDocument | null>;
  findUserErasableMCPServers: (userId: string) => Promise<ErasableMCPServer[]>;
  deleteMCPServersWithAcl: (ids: string[]) => Promise<number>;
  findMCPServerOAuthTokenUserIds: (serverName: string, tenantId?: string) => Promise<string[]>;
  findMCPServerViewerEntries: (serverId: string) => Promise<MCPServerViewerEntry[]>;
  findMCPServerViewerUserIds: (entries: MCPServerViewerPrincipal[]) => Promise<string[]>;
  findMCPServerSharedViewerEntries: (serverId: string) => Promise<MCPServerViewerEntry[]>;
  findMCPServerViewerUserIdPage: (
    params: MCPAudiencePageQuery & {
      serverId: string;
      entries: MCPServerViewerPrincipal[];
    },
  ) => Promise<string[]>;
  findMCPServerOAuthTokenUserIdPage: (
    params: MCPAudiencePageQuery & {
      serverName: string;
      tenantId?: string;
    },
  ) => Promise<string[]>;
  saveMCPAudiencePage: (page: {
    jobId: string;
    seq: number;
    ids?: string[];
    header?: Record<string, unknown>;
  }) => Promise<void>;
  getMCPAudiencePage: (
    jobId: string,
    seq: number,
  ) => Promise<{ ids: string[]; header?: Record<string, unknown> } | null>;
  deleteMCPAudiencePages: (jobId: string, options?: { after?: number }) => Promise<void>;
} {
  /** Name reservations rely on the unique index, which `init()` skips with auto-indexing off. */
  const nameIndex = createIndexGate(() => mongoose.models.MCPName);

  /**
   * Removes the extra rows of reservations made without the unique index, which hold a name and a
   * tenant only. The oldest of each stays, so servers doing this at once never free a name.
   */
  function removeDuplicateNames(): Promise<number> {
    return runAsSystem(async () => {
      const rows = await mongoose.models.MCPName.find({})
        .select('name tenantId')
        .sort({ _id: 1 })
        .lean<Array<{ _id: Types.ObjectId; name: string; tenantId?: string | null }>>();
      const kept = new Set<string>();
      const extra: Types.ObjectId[] = [];
      for (const { _id, name, tenantId } of rows) {
        const key = JSON.stringify([tenantId ?? null, name]);
        if (kept.has(key)) {
          extra.push(_id);
        }
        kept.add(key);
      }
      if (extra.length > 0) {
        await mongoose.models.MCPName.deleteMany({ _id: { $in: extra } });
      }
      return extra.length;
    });
  }

  /** Resolves once the unique name index exists, removing duplicates that stop it, once. */
  async function ensureNameIndex(): Promise<void> {
    try {
      await nameIndex();
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      logger.warn(
        `[ensureNameIndex] Removing duplicate rows of mcpnames to build its unique index: ${(error as Error).message}`,
      );
      const removed = await removeDuplicateNames();
      logger.warn(`[ensureNameIndex] Removed ${removed} duplicate rows of mcpnames`);
      await nameIndex();
    }
  }

  /** A deletion must not fail for want of the index, so it then reserves the name without it. */
  async function tryNameIndex(): Promise<void> {
    try {
      await ensureNameIndex();
    } catch (error) {
      logger.error(
        `[tryNameIndex] Reserving in mcpnames without its unique index: ${(error as Error).message}`,
      );
    }
  }

  const { detachListingSources } = createListingMethods(mongoose);
  /**
   * Finds the next available server name by checking DB and reserved-name collisions.
   * If baseName is taken or reserved, returns baseName-2, baseName-3, etc.
   */
  async function findNextAvailableServerName(
    baseName: string,
    reservedServerNames: Set<string> = new Set(),
  ): Promise<string> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;

    // Find all servers with matching base name pattern (baseName or baseName-N)
    const escapedBaseName = escapeRegex(baseName);
    const matchingNamePattern = new RegExp(`^${escapedBaseName}(-\\d+)?$`);
    const existing = await MCPServer.find({
      serverName: { $regex: matchingNamePattern },
    })
      .select('serverName')
      .lean<Array<{ serverName: string }>>();

    // Old reservations lost their tenant identity. Treat them as global tombstones;
    // assigning them to a guessed tenant could resurrect a retired capability name.
    const [reservations, legacyReservations] = await Promise.all([
      mongoose.models.MCPName.find({ name: { $regex: matchingNamePattern } })
        .select('name')
        .lean<Array<{ name: string }>>(),
      // Deliberately bypass tenant filtering only for these tenantless rows.
      runAsSystem(async () =>
        mongoose.models.MCPName.find({
          name: { $regex: matchingNamePattern },
          tenantId: { $in: [null, ''] },
        })
          .select('name')
          .lean<Array<{ name: string }>>(),
      ),
    ]);
    const referenced = await mongoose.models.Agent?.find({
      mcpServerNames: { $regex: matchingNamePattern },
    })
      .select('mcpServerNames')
      .lean<Array<{ mcpServerNames: string[] }>>();
    const existingNames = new Set([
      ...(referenced ?? []).flatMap((agent) =>
        agent.mcpServerNames.filter((name) => matchingNamePattern.test(name)),
      ),
      ...reservations.map((entry) => entry.name),
      ...legacyReservations.map((entry) => entry.name),
      ...existing.map((server) => server.serverName),
      ...Array.from(reservedServerNames).filter((serverName) =>
        matchingNamePattern.test(serverName),
      ),
    ]);

    if (existingNames.size === 0) {
      return baseName;
    }

    let highest = 1;
    for (const name of existingNames) {
      if (name === baseName) continue;
      const suffix = Number(name.slice(baseName.length + 1));
      if (Number.isSafeInteger(suffix)) highest = Math.max(highest, suffix);
    }

    // Legacy names may contain suffixes beyond safe integer precision. Keep allocation in
    // the safe range and check the exact reserved names, including tenantless tombstones.
    let suffix = highest === Number.MAX_SAFE_INTEGER ? 2 : highest + 1;
    while (existingNames.has(`${baseName}-${suffix}`)) suffix++;
    return `${baseName}-${suffix}`;
  }

  /**
   * Create a new MCP server with retry logic for handling race conditions.
   * When multiple requests try to create servers with the same title simultaneously,
   * they may get the same serverName from findNextAvailableServerName() before any
   * creates the record (TOCTOU race condition). This is handled by retrying with
   * exponential backoff when a duplicate key error occurs.
   * @param data - Object containing config (with title, description, url, etc.) and author
   * @returns The created MCP server document
   */
  async function createMCPServer(data: {
    config: MCPOptions;
    author: string | Types.ObjectId;
    reservedServerNames?: Iterable<string>;
    /** Marks a server the marketplace materializes for a listing; see the schema field. */
    listingId?: string | Types.ObjectId;
  }): Promise<MCPServerDocument> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    let lastError: unknown;
    const reservedServerNames = new Set(data.reservedServerNames ?? []);
    if (data.listingId) {
      const existing = await findMCPServerByListingId(data.listingId.toString(), { primary: true });
      if (existing) {
        return existing;
      }
    }

    /** Outside the retries: a failed build must not read as a taken server name. */
    await ensureNameIndex();
    for (let attempt = 0; attempt < MAX_CREATE_RETRIES; attempt++) {
      try {
        // Generate serverName from title, with fallback to nanoid if no title
        // Important: regenerate on each attempt to get fresh available name
        let serverName: string;
        if (data.config.title) {
          const baseSlug = generateServerNameFromTitle(data.config.title);
          serverName = await findNextAvailableServerName(baseSlug, reservedServerNames);
        } else {
          serverName = `mcp-${nanoid(16)}`;
        }

        await mongoose.models.MCPName.create({ name: serverName });
        const newServer = await MCPServer.create({
          serverName,
          normalizedServerName: normalizeServerName(serverName),
          config: data.config,
          author: data.author,
          ...(data.listingId ? { listingId: data.listingId } : {}),
        });

        return newServer.toObject() as MCPServerDocument;
      } catch (error) {
        lastError = error;

        /** A concurrent create won this listing: return its server, not another under a new name. */
        if (data.listingId && isListingDuplicate(error)) {
          const winner = await findMCPServerByListingId(data.listingId.toString(), {
            primary: true,
          });
          if (winner) {
            return winner;
          }
        }

        // Only retry on duplicate key errors (serverName collision)
        if (isDuplicateKeyError(error) && attempt < MAX_CREATE_RETRIES - 1) {
          // Exponential backoff: 10ms, 20ms, 40ms
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
          logger.debug(
            `[createMCPServer] Duplicate serverName detected, retrying (attempt ${attempt + 2}/${MAX_CREATE_RETRIES}) after ${delay}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        // Not a duplicate key error or out of retries - throw immediately
        throw error;
      }
    }

    // Should not reach here, but TypeScript requires a return
    throw lastError;
  }

  /**
   * Find an MCP server by serverName
   * @param serverName - The unique server name identifier
   * @returns The MCP server document or null
   */
  async function findMCPServerByServerName(serverName: string): Promise<MCPServerDocument | null> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    return await MCPServer.findOne({ serverName }).lean<MCPServerDocument>();
  }

  /**
   * Find an MCP server by MongoDB ObjectId
   * @param _id - The MongoDB ObjectId
   * @returns The MCP server document or null
   */
  async function findMCPServerByListingId(
    listingId: string,
    options?: { primary?: boolean },
  ): Promise<MCPServerDocument | null> {
    if (!Types.ObjectId.isValid(listingId)) {
      return null;
    }
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    const query = MCPServer.findOne({ listingId: new Types.ObjectId(listingId) });
    return (options?.primary ? query.read('primary') : query).lean<MCPServerDocument>();
  }

  async function findMCPServerByObjectId(
    _id: string | Types.ObjectId,
  ): Promise<MCPServerDocument | null> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    return await MCPServer.findById(_id).lean<MCPServerDocument>();
  }

  /**
   * Get a paginated list of MCP servers by IDs with filtering and search
   * @param ids - Array of ObjectIds to include
   * @param otherParams - Additional filter parameters (e.g., search)
   * @param limit - Page size limit (null for no pagination)
   * @param after - Cursor for pagination
   * @returns Paginated list of MCP servers
   */
  async function getListMCPServersByIds({
    ids = [],
    otherParams = {},
    limit = null,
    after = null,
  }: {
    ids?: Types.ObjectId[];
    otherParams?: QueryFilter<MCPServerDocument>;
    limit?: number | null;
    after?: string | null;
  }): Promise<{
    data: MCPServerDocument[];
    has_more: boolean;
    after: string | null;
  }> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    const isPaginated = limit !== null && limit !== undefined;
    const normalizedLimit = isPaginated
      ? Math.min(Math.max(1, parseInt(String(limit)) || NORMALIZED_LIMIT_DEFAULT), 100)
      : null;

    // Build base query combining accessible servers with other filters
    const baseQuery: QueryFilter<MCPServerDocument> = { ...otherParams, _id: { $in: ids } };

    // Add cursor condition
    if (after) {
      try {
        const cursor = JSON.parse(Buffer.from(after, 'base64').toString('utf8'));
        const { updatedAt, _id } = cursor;

        const cursorCondition = {
          $or: [
            { updatedAt: { $lt: new Date(updatedAt) } },
            { updatedAt: new Date(updatedAt), _id: { $gt: new mongoose.Types.ObjectId(_id) } },
          ],
        };

        // Merge cursor condition with base query
        if (Object.keys(baseQuery).length > 0) {
          baseQuery.$and = [{ ...baseQuery }, cursorCondition];
          // Remove the original conditions from baseQuery to avoid duplication
          Object.keys(baseQuery).forEach((key) => {
            if (key !== '$and') {
              delete baseQuery[key];
            }
          });
        }
      } catch (error) {
        // Invalid cursor, ignore
        logger.warn('[getListMCPServersByIds] Invalid cursor provided', error);
      }
    }

    if (normalizedLimit === null) {
      // No pagination - return all matching servers
      const servers = await MCPServer.find(baseQuery)
        .sort({ updatedAt: -1, _id: 1 })
        .lean<MCPServerDocument[]>();

      return {
        data: servers,
        has_more: false,
        after: null,
      };
    }

    // Paginated query - assign to const to help TypeScript
    const servers = await MCPServer.find(baseQuery)
      .sort({ updatedAt: -1, _id: 1 })
      .limit(normalizedLimit + 1)
      .lean<MCPServerDocument[]>();

    const hasMore = servers.length > normalizedLimit;
    const data = hasMore ? servers.slice(0, normalizedLimit) : servers;

    let nextCursor = null;
    if (hasMore && data.length > 0) {
      const lastItem = data[data.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          updatedAt: lastItem.updatedAt,
          _id: lastItem._id,
        }),
      ).toString('base64');
    }

    return {
      data,
      has_more: hasMore,
      after: nextCursor,
    };
  }

  /**
   * Update an MCP server
   * @param serverName - The MCP server ID
   * @param updateData - Object containing config to update
   * @returns The updated MCP server document or null
   */
  async function updateMCPServer(
    serverName: string,
    updateData: { config?: MCPOptions },
  ): Promise<MCPServerDocument | null> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    return await MCPServer.findOneAndUpdate(
      { serverName },
      { $set: updateData },
      { returnDocument: 'after', runValidators: true },
    ).lean<MCPServerDocument>();
  }

  /** The projection applies the same literal replacement to the returned pre-image. */
  async function replaceMCPServerConfig(serverName: string, config: MCPOptions) {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    const replacement = { config, updatedAt: new Date() };
    return await MCPServer.findOneAndUpdate(
      { serverName },
      { $set: replacement },
      {
        returnDocument: 'before',
        timestamps: false,
        runValidators: true,
        projection: {
          _id: 0,
          previous: '$$ROOT',
          next: { $mergeObjects: ['$$ROOT', { $literal: replacement }] },
        },
      },
    ).lean<{ previous: MCPServerDocument; next: MCPServerDocument } | null>();
  }

  /**
   * Delete an MCP server
   * @param serverName - The MCP server ID
   * @returns The deleted MCP server document or null
   */
  async function deleteMCPServer(serverName: string): Promise<MCPServerDocument | null> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    await tryNameIndex();
    await mongoose.models.MCPName.updateOne(
      { name: serverName },
      { $setOnInsert: { name: serverName } },
      { upsert: true },
    );
    const deleted = await MCPServer.findOneAndDelete({ serverName }).lean<MCPServerDocument>();
    if (deleted) {
      await detachServerListings([deleted._id]);
      await purgeUsage(mongoose, 'mcp', [deleted._id], deleted.tenantId ?? null);
    }
    return deleted;
  }

  /** A listing keeps its versions when its source server goes, but can no longer cut new ones. */
  async function detachServerListings(ids: Array<string | Types.ObjectId>): Promise<void> {
    try {
      await detachListingSources(ResourceType.MCPSERVER, ids);
    } catch (error) {
      logger.error('[detachServerListings] Could not detach marketplace listings:', error);
    }
  }

  /**
   * Get MCP servers by their serverName strings
   * @param names - Array of serverName strings to fetch
   * @returns Object containing array of MCP server documents
   */
  async function getListMCPServersByNames({ names = [] }: { names: string[] }): Promise<{
    data: MCPServerDocument[];
  }> {
    if (names.length === 0) {
      return { data: [] };
    }
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    const servers = await MCPServer.find({ serverName: { $in: names } }).lean<
      MCPServerDocument[]
    >();
    return { data: servers };
  }

  /**
   * Account erasure: servers solely owned by the user, plus legacy (pre-ACL) servers that only
   * carry the author field. Servers shared with another owner are not returned.
   */
  async function findUserErasableMCPServers(userId: string): Promise<ErasableMCPServer[]> {
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument> | undefined;
    const AclEntry = mongoose.models.AclEntry;
    if (!MCPServer || !AclEntry) {
      return [];
    }

    const userObjectId = new mongoose.Types.ObjectId(userId);
    const soleOwnedIds = await deps.getSoleOwnedResourceIds(userObjectId, ResourceType.MCPSERVER);
    /** A marketplace server outlives its publishing author: installs keep using it. */
    const authoredServers = await MCPServer.find({
      author: userObjectId,
      listingId: { $exists: false },
    })
      .select('_id serverName')
      .lean<Array<{ _id: Types.ObjectId; serverName: string }>>();
    const migratedEntries =
      authoredServers.length > 0
        ? await AclEntry.find({
            resourceType: ResourceType.MCPSERVER,
            resourceId: { $in: authoredServers.map((s) => s._id) },
          })
            .select('resourceId')
            .lean<Array<{ resourceId: Types.ObjectId }>>()
        : [];
    const migratedIds = new Set(migratedEntries.map((e) => e.resourceId.toString()));
    const legacyServers = authoredServers.filter((s) => !migratedIds.has(s._id.toString()));
    const aclOwnedServers =
      soleOwnedIds.length > 0
        ? await MCPServer.find({ _id: { $in: soleOwnedIds } })
            .select('_id serverName')
            .lean<Array<{ _id: Types.ObjectId; serverName: string }>>()
        : [];
    const found = new Set(aclOwnedServers.map((s) => s._id.toString()));
    /** Sole-owned ids whose server is already gone keep an empty name so the ACLs still get cleaned. */
    const residual = soleOwnedIds
      .filter((id) => !found.has(id.toString()))
      .map((id) => ({ id: id.toString(), serverName: '' }));
    return [
      ...[...aclOwnedServers, ...legacyServers].map((s) => ({
        id: s._id.toString(),
        serverName: s.serverName,
      })),
      ...residual,
    ];
  }

  /** Users holding an OAuth credential record for the server, used to fence them on removal. */
  async function findMCPServerOAuthTokenUserIds(
    serverName: string,
    tenantId?: string,
  ): Promise<string[]> {
    const Token = mongoose.models.Token;
    if (!Token) {
      return [];
    }
    const identifier = `mcp:${serverName}`;
    /** Server names are unique per tenant, so a tenantless owner only matches tenantless tokens. */
    const userIds = await Token.distinct('userId', {
      tenantId: tenantId ?? null,
      identifier: { $in: [identifier, `${identifier}:client`, `${identifier}:refresh`] },
    });
    return userIds.map(String);
  }

  /** Principals holding view access on the server, used to find users it was shared with. */
  async function findMCPServerViewerEntries(serverId: string): Promise<MCPServerViewerEntry[]> {
    const entries = await mongoose.models.AclEntry.find({
      resourceType: ResourceType.MCPSERVER,
      resourceId: new mongoose.Types.ObjectId(serverId),
      permBits: { $in: permissionBitSupersets(PermissionBits.VIEW) },
    })
      .select('principalType principalId')
      .lean<Array<{ principalType: string; principalId?: Types.ObjectId | string }>>();
    return entries.map((entry) => ({
      principalType: entry.principalType,
      principalId: entry.principalId?.toString(),
    }));
  }

  /**
   * Users a server's view ACL names directly or through a group, so its removal can fence viewers
   * who hold no OAuth credential. Role and public principals are not enumerated.
   */
  async function findMCPServerViewerUserIds(
    entries: MCPServerViewerPrincipal[],
  ): Promise<string[]> {
    const userIds = new Set<string>();
    const groupIds = new Set<string>();
    for (const entry of entries) {
      const principalId = entry.principalId?.toString();
      if (!principalId) {
        continue;
      }
      if (entry.principalType === PrincipalType.USER) {
        userIds.add(principalId);
      } else if (
        entry.principalType === PrincipalType.GROUP &&
        OBJECT_ID_PATTERN.test(principalId)
      ) {
        groupIds.add(principalId);
      }
    }
    if (groupIds.size === 0) {
      return [...userIds];
    }
    const groups = await mongoose.models.Group.find({
      _id: { $in: [...groupIds].map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select('memberIds')
      .lean<Array<{ memberIds?: string[] }>>();
    /** `memberIds` holds `idOnTheSource` for external users and the user id otherwise. */
    const memberIds = [...new Set(groups.flatMap((group) => group.memberIds ?? []))];
    if (memberIds.length === 0) {
      return [...userIds];
    }
    const objectIds = memberIds
      .filter((id) => OBJECT_ID_PATTERN.test(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const members = await mongoose.models.User.find({
      $or: [
        { idOnTheSource: { $in: memberIds } },
        ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : []),
      ],
    })
      .select('_id')
      .lean<Array<{ _id: Types.ObjectId }>>();
    for (const member of members) {
      userIds.add(member._id.toString());
    }
    return [...userIds];
  }

  /** View entries other than single users (groups, roles, public): few per server. */
  async function findMCPServerSharedViewerEntries(
    serverId: string,
  ): Promise<MCPServerViewerEntry[]> {
    const entries = await mongoose.models.AclEntry.find({
      resourceType: ResourceType.MCPSERVER,
      resourceId: new mongoose.Types.ObjectId(serverId),
      principalType: { $ne: PrincipalType.USER },
      permBits: { $in: permissionBitSupersets(PermissionBits.VIEW) },
    })
      .select('principalType principalId')
      .lean<Array<{ principalType: string; principalId?: Types.ObjectId | string }>>();
    return entries.map((entry) => ({
      principalType: entry.principalType,
      principalId: entry.principalId?.toString(),
    }));
  }

  /**
   * One page of the users with view access, named by a USER entry or as a member of a group among
   * `entries`, in ascending id order. Both sources are read in id order, so the page is exact.
   */
  async function findMCPServerViewerUserIdPage({
    serverId,
    entries,
    after,
    limit,
  }: MCPAudiencePageQuery & {
    serverId: string;
    entries: MCPServerViewerPrincipal[];
  }): Promise<string[]> {
    const from = after ? { $gt: new mongoose.Types.ObjectId(after) } : undefined;
    const direct = mongoose.models.AclEntry.find({
      resourceType: ResourceType.MCPSERVER,
      resourceId: new mongoose.Types.ObjectId(serverId),
      principalType: PrincipalType.USER,
      permBits: { $in: permissionBitSupersets(PermissionBits.VIEW) },
      ...(from && { principalId: from }),
    })
      .sort({ principalId: 1 })
      .limit(limit)
      .select('principalId')
      .lean<Array<{ principalId: Types.ObjectId }>>()
      .then((rows) => rows.map((row) => row.principalId.toString()));
    const groupIds = entries
      .filter((entry) => entry.principalType === PrincipalType.GROUP)
      .map((entry) => entry.principalId?.toString() ?? '')
      .filter((id) => OBJECT_ID_PATTERN.test(id));
    const members = async (): Promise<string[]> => {
      if (groupIds.length === 0) {
        return [];
      }
      const groups = await mongoose.models.Group.find({
        _id: { $in: groupIds.map((id) => new mongoose.Types.ObjectId(id)) },
      })
        .select('memberIds')
        .lean<Array<{ memberIds?: string[] }>>();
      /** `memberIds` holds `idOnTheSource` for external users and the user id otherwise. */
      const memberIds = [...new Set(groups.flatMap((group) => group.memberIds ?? []))];
      if (memberIds.length === 0) {
        return [];
      }
      const objectIds = memberIds
        .filter((id) => OBJECT_ID_PATTERN.test(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      const users = await mongoose.models.User.find({
        $or: [
          { idOnTheSource: { $in: memberIds } },
          ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : []),
        ],
        ...(from && { _id: from }),
      })
        .sort({ _id: 1 })
        .limit(limit)
        .select('_id')
        .lean<Array<{ _id: Types.ObjectId }>>();
      return users.map((user) => user._id.toString());
    };
    const [users, grouped] = await Promise.all([direct, members()]);
    return firstIds([users, grouped], limit);
  }

  /** One page of the users holding an OAuth credential record for the server, in ascending id order. */
  async function findMCPServerOAuthTokenUserIdPage({
    serverName,
    tenantId,
    after,
    limit,
  }: MCPAudiencePageQuery & { serverName: string; tenantId?: string }): Promise<string[]> {
    const Token = mongoose.models.Token;
    if (!Token) {
      return [];
    }
    const identifier = `mcp:${serverName}`;
    /** A user holds up to one record per identifier, so three rows per user fill a page. */
    const rows = await Token.find({
      identifier: { $in: [identifier, `${identifier}:client`, `${identifier}:refresh`] },
      tenantId: tenantId ?? null,
      ...(after && { userId: { $gt: new mongoose.Types.ObjectId(after) } }),
    })
      .sort({ userId: 1 })
      .limit(limit * 3)
      .select('userId')
      .lean<Array<{ userId: Types.ObjectId }>>();
    return firstIds([rows.map((row) => row.userId.toString())], limit);
  }

  const AudiencePage = () => mongoose.models.MCPAudiencePage;

  /** Writes one audience page of a job; a rerun overwrites it in place. */
  async function saveMCPAudiencePage({
    jobId,
    seq,
    ids = [],
    header,
  }: {
    jobId: string;
    seq: number;
    ids?: string[];
    header?: Record<string, unknown>;
  }): Promise<void> {
    await AudiencePage().updateOne(
      { jobId: new mongoose.Types.ObjectId(jobId), seq },
      { $set: { ids, ...(header && { header }) } },
      { upsert: true },
    );
  }

  async function getMCPAudiencePage(
    jobId: string,
    seq: number,
  ): Promise<{ ids: string[]; header?: Record<string, unknown> } | null> {
    const page = await AudiencePage()
      .findOne({ jobId: new mongoose.Types.ObjectId(jobId), seq })
      .read('primary')
      .lean<{ ids?: string[]; header?: Record<string, unknown> }>();
    return page ? { ids: page.ids ?? [], header: page.header } : null;
  }

  /** Deletes a job's audience pages, or only those after page `after`. */
  async function deleteMCPAudiencePages(
    jobId: string,
    options: { after?: number } = {},
  ): Promise<void> {
    await AudiencePage().deleteMany({
      jobId: new mongoose.Types.ObjectId(jobId),
      ...(options.after !== undefined && { seq: { $gt: options.after } }),
    });
  }

  /** Deletes MCP servers by id together with every ACL entry on them. */
  async function deleteMCPServersWithAcl(ids: string[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    const MCPServer = mongoose.models.MCPServer as Model<MCPServerDocument>;
    const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));
    const servers = await MCPServer.find({ _id: { $in: objectIds } })
      .select('serverName tenantId')
      .lean<Array<{ _id: Types.ObjectId; serverName: string; tenantId?: string }>>();
    await tryNameIndex();
    await Promise.all(
      servers.map(({ serverName }) =>
        mongoose.models.MCPName.updateOne(
          { name: serverName },
          { $setOnInsert: { name: serverName } },
          { upsert: true },
        ),
      ),
    );
    const result = await MCPServer.deleteMany({ _id: { $in: objectIds } });
    await purgeByTenant(mongoose, 'mcp', servers);
    await detachServerListings(objectIds);
    /** ACL entries are the retry discovery key for sole-owned servers, so they go last. */
    await mongoose.models.AclEntry.deleteMany({
      resourceType: ResourceType.MCPSERVER,
      resourceId: { $in: objectIds },
    });
    return result.deletedCount ?? 0;
  }

  return {
    findUserErasableMCPServers,
    deleteMCPServersWithAcl,
    findMCPServerOAuthTokenUserIds,
    findMCPServerViewerEntries,
    findMCPServerViewerUserIds,
    findMCPServerSharedViewerEntries,
    findMCPServerViewerUserIdPage,
    findMCPServerOAuthTokenUserIdPage,
    saveMCPAudiencePage,
    getMCPAudiencePage,
    deleteMCPAudiencePages,
    createMCPServer,
    findMCPServerByServerName,
    findMCPServerByObjectId,
    findMCPServerByListingId,
    getListMCPServersByIds,
    getListMCPServersByNames,
    updateMCPServer,
    replaceMCPServerConfig,
    deleteMCPServer,
  };
}

export type MCPServerMethods = ReturnType<typeof createMCPServerMethods>;
