import { PrincipalType, ResourceType, PermissionBits } from 'librechat-data-provider';
import type { AnyBulkWriteOperation, ObjectId } from 'mongodb';
import type { Connection } from 'mongoose';
import { permissionBitSupersets } from '~/methods/aclEntry';
import logger from '~/config/winston';

/** Agent ids listed per group unless the caller asks for more; the counts are always complete. */
const DEFAULT_MAX_IDS = 20;
/** Upper bound on the startup probe, which reads every agent with an MCP server once migrated. */
const STARTUP_PROBE_MAX_TIME_MS = 5_000;

interface AgentRow {
  _id: ObjectId;
  id?: string;
  author?: ObjectId;
  tenantId?: string | null;
  updatedAt?: Date | null;
  mcpServerNames?: string[];
  mcpServerGrants?: Array<{ name: string; source: 'user' | 'config'; dbId?: string }>;
}

interface ServerRow {
  _id: ObjectId;
  author?: ObjectId;
  serverName?: string;
  tenantId?: string | null;
}

interface UserRow {
  _id: ObjectId;
  role?: string;
  idOnTheSource?: string;
}

/** Every agent a statement holds for, by number, and the first of their ids. */
export interface AgentMCPGrantGroup {
  count: number;
  ids: string[];
}

export interface AgentMCPGrantMigrationResult {
  pending: number;
  /** Already-initialized agents with at least one missing grant that can be added. */
  repairs: number;
  updated: number;
  skipped: number;
  /** Agents with at least one grant to add. */
  granted: AgentMCPGrantGroup;
  /** Agents left with the name of a stored server that their owner cannot use. */
  denied: AgentMCPGrantGroup;
  /** Agents left with a name no stored server has: a librechat.yaml server or a deleted one. */
  unknown: AgentMCPGrantGroup;
}

const tenantFilter = (tenant: string | null | undefined) =>
  tenant ? { tenantId: tenant } : { tenantId: { $in: [null, ''] } };

/**
 * Bind legacy names and fill gaps without replacing an existing identity. A name that gets no
 * grant stays on the agent: only a grant conveys access, and a later run or save still needs it.
 */
export async function migrateAgentMCPGrants(
  connection: Connection,
  options: { dryRun?: boolean; batchSize?: number; maxIds?: number } = {},
): Promise<AgentMCPGrantMigrationResult> {
  const size = options.batchSize ?? 100;
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }
  const maxIds = options.maxIds ?? DEFAULT_MAX_IDS;
  if (!Number.isSafeInteger(maxIds) || maxIds < 0) {
    throw new RangeError('maxIds must be a non-negative integer');
  }
  const db = connection.db!;
  const agents = db.collection<AgentRow>('agents');
  const servers = db.collection<ServerRow>('mcpservers');
  const users = db.collection<UserRow>('users');
  const groups = db.collection<{ _id: ObjectId; memberIds?: string[] }>('groups');
  const entries = db.collection<{
    resourceId: ObjectId;
    principalType: string;
    principalId?: ObjectId | string;
    permBits: number;
    expiredAt?: Date;
  }>('aclentries');
  const result: AgentMCPGrantMigrationResult = {
    pending: 0,
    repairs: 0,
    updated: 0,
    skipped: 0,
    granted: { count: 0, ids: [] },
    denied: { count: 0, ids: [] },
    unknown: { count: 0, ids: [] },
  };
  const record = (group: AgentMCPGrantGroup, agent: AgentRow) => {
    group.count++;
    if (group.ids.length < maxIds) group.ids.push(agent.id ?? agent._id.toString());
  };
  let batch: AnyBulkWriteOperation<AgentRow>[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    // eslint-disable-next-line no-restricted-syntax -- offline all-tenant migration; guarded tenant-scoped _id filters
    const written = await agents.bulkWrite(batch, { ordered: false });
    result.updated += written.modifiedCount;
    result.skipped += batch.length - written.modifiedCount;
    batch = [];
  };

  for await (const agent of agents
    .find(
      { 'mcpServerNames.0': { $exists: true } },
      {
        projection: {
          _id: 1,
          id: 1,
          author: 1,
          tenantId: 1,
          updatedAt: 1,
          mcpServerNames: 1,
          mcpServerGrants: 1,
        },
      },
    )
    .batchSize(size)) {
    const names = agent.mcpServerNames;
    if (!Array.isArray(names) || names.length === 0) continue;
    const prior = agent.mcpServerGrants;
    const covered = new Set(prior?.map((grant) => grant.name));
    const missing = [
      ...new Set(names.filter((name) => typeof name === 'string' && !covered.has(name))),
    ];
    if (missing.length === 0) continue;
    if (prior === undefined) result.pending++;
    const tenant = tenantFilter(agent.tenantId);
    const user = agent.author
      ? await users.findOne(
          { _id: agent.author, ...tenant },
          { projection: { role: 1, idOnTheSource: 1 } },
        )
      : null;
    const member = user?.idOnTheSource || agent.author?.toString();
    const [matches, memberships] = await Promise.all([
      servers
        .find(
          { serverName: { $in: missing }, ...tenant },
          { projection: { _id: 1, author: 1, serverName: 1 } },
        )
        .toArray(),
      member
        ? groups.find({ memberIds: member, ...tenant }, { projection: { _id: 1 } }).toArray()
        : Promise.resolve([]),
    ]);
    const byName = new Map<string, ServerRow[]>();
    for (const server of matches) {
      if (!server.serverName) continue;
      const rows = byName.get(server.serverName) ?? [];
      rows.push(server);
      byName.set(server.serverName, rows);
    }
    const ids = matches.map((server) => server._id);
    const acl =
      user && ids.length
        ? await entries
            .find(
              {
                resourceType: ResourceType.MCPSERVER,
                resourceId: { $in: ids },
                ...tenant,
                $nor: [{ expiredAt: { $lte: new Date() } }],
                permBits: { $in: [...permissionBitSupersets(PermissionBits.VIEW)] },
                $or: [
                  { principalType: PrincipalType.PUBLIC },
                  { principalType: PrincipalType.USER, principalId: agent.author },
                  ...(user.role
                    ? [{ principalType: PrincipalType.ROLE, principalId: user.role }]
                    : []),
                  ...(memberships.length
                    ? [
                        {
                          principalType: PrincipalType.GROUP,
                          principalId: { $in: memberships.map((group) => group._id) },
                        },
                      ]
                    : []),
                ],
              },
              { projection: { resourceId: 1 } },
            )
            .toArray()
        : [];
    const allowed = new Set(acl.map((entry) => entry.resourceId.toString()));
    const grants: NonNullable<AgentRow['mcpServerGrants']> = [...(prior ?? [])];
    let approved = false;
    let denied = false;
    let unknown = false;
    for (const name of missing) {
      const candidates = byName.get(name);
      if (!candidates) {
        unknown = true;
        continue;
      }
      const server = candidates[0];
      if (!user || candidates.length !== 1 || !allowed.has(server._id.toString())) {
        denied = true;
        continue;
      }
      approved = true;
      grants.push({ name, source: 'user', dbId: server._id.toString() });
    }
    if (approved) record(result.granted, agent);
    if (denied) record(result.denied, agent);
    if (unknown) record(result.unknown, agent);
    if (prior !== undefined) {
      if (!approved) continue;
      result.repairs++;
    }
    if (options.dryRun) continue;
    batch.push({
      updateOne: {
        filter: {
          _id: agent._id,
          author: agent.author,
          tenantId: agent.tenantId ?? null,
          updatedAt: agent.updatedAt ?? null,
          mcpServerNames: names,
          mcpServerGrants: prior === undefined ? { $exists: false } : { $eq: prior },
        },
        update: {
          $set: {
            mcpServerGrants: grants,
            /** Invalidate in-flight editor writes even if their timestamps would collide. */
            updatedAt: new Date(Math.max(Date.now(), (agent.updatedAt?.getTime() ?? 0) + 1)),
          },
        },
      },
    });
    if (batch.length >= size) await flush();
  }
  if (!options.dryRun) await flush();
  return result;
}

function formatGroup({ count, ids }: AgentMCPGrantGroup): string {
  if (ids.length === 0) return String(count);
  const more = count > ids.length ? `, and ${count - ids.length} more` : '';
  return `${count} (${ids.join(', ')}${more})`;
}

/** The migration's result as the text an admin decides on: counts and agent ids only. */
export function formatAgentMCPGrantReport(
  result: AgentMCPGrantMigrationResult,
  options: { dryRun?: boolean } = {},
): string {
  const lines = [
    options.dryRun
      ? `Dry run: nothing was changed. Agents not migrated yet: ${result.pending}.`
      : `Agents updated: ${result.updated}.`,
    `Agents that get a grant: ${formatGroup(result.granted)}`,
    `Agents left with a server their owner cannot use: ${formatGroup(result.denied)}`,
  ];
  if (result.denied.count > 0) {
    lines.push(
      '  People who reach that server only through the agent cannot use it. Give the owner of the',
      '  agent access to the server, then run this migration again. This does not apply to a server',
      '  that librechat.yaml defines under the same name.',
    );
  }
  lines.push(
    `Agents left with a name that no server created in the UI has: ${formatGroup(result.unknown)}`,
  );
  if (result.unknown.count > 0) {
    lines.push(
      '  This script does not read librechat.yaml, so it cannot tell a server defined there, which',
      '  keeps working and needs no grant, from a server that was deleted.',
    );
  }
  if (result.skipped > 0) {
    lines.push(
      `Agents changed by someone else during the run and not updated: ${result.skipped}. Run it again.`,
    );
  }
  return lines.join('\n');
}

/**
 * Logs a startup warning while an agent saved before MCP grants existed has not been migrated.
 * A best-effort diagnostic: a failed check is logged and never blocks startup.
 */
export async function warnOnUnmigratedAgentMCPGrants(connection: Connection): Promise<void> {
  try {
    const agent = await connection
      .db!.collection('agents')
      .findOne(
        { mcpServerNames: { $type: 'string' }, mcpServerGrants: { $exists: false } },
        { projection: { _id: 1 }, maxTimeMS: STARTUP_PROBE_MAX_TIME_MS },
      );
    if (agent != null) {
      logger.warn(
        '[AgentMCPGrantMigration] Some agents saved by an earlier version have no MCP server grants; people who reach a server created in the UI only through a shared agent cannot use it until you run: npm run migrate:agent-mcp-grants',
      );
    }
  } catch (error) {
    logger.error('[AgentMCPGrantMigration] Failed to check the agent MCP grant migration:', error);
  }
}
