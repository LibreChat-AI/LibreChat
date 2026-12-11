import { PrincipalType, ResourceType, PermissionBits } from 'librechat-data-provider';
import type { AnyBulkWriteOperation, ObjectId } from 'mongodb';
import type { Connection } from 'mongoose';
import { permissionBitSupersets } from '~/methods/aclEntry';

interface AgentRow {
  _id: ObjectId;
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

export interface AgentMCPGrantMigrationResult {
  pending: number;
  /** Already-initialized agents with at least one missing grant that can be added. */
  repairs: number;
  updated: number;
  skipped: number;
}

const tenantFilter = (tenant: string | null | undefined) =>
  tenant ? { tenantId: tenant } : { tenantId: { $in: [null, ''] } };

/** Bind legacy names and fill gaps without replacing an existing identity. */
export async function migrateAgentMCPGrants(
  connection: Connection,
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<AgentMCPGrantMigrationResult> {
  const size = options.batchSize ?? 100;
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError('batchSize must be a positive integer');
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
  const result: AgentMCPGrantMigrationResult = { pending: 0, repairs: 0, updated: 0, skipped: 0 };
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
    const approved: string[] = [];
    for (const name of missing) {
      const candidates = byName.get(name);
      if (!user || candidates?.length !== 1) continue;
      const server = candidates[0];
      if (!allowed.has(server._id.toString())) continue;
      approved.push(name);
      grants.push({ name, source: 'user', dbId: server._id.toString() });
    }
    if (prior !== undefined) {
      if (approved.length === 0) continue;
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
            ...(prior === undefined && { mcpServerNames: approved }),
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
