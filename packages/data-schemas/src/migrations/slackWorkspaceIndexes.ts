import { nanoid } from 'nanoid';
import type { Connection } from 'mongoose';
import { SLACK_APP_OWNER_PARTITION } from '~/models/slackWorkspace';
import { buildIndexWithRetry } from '~/utils/retry';

export const LEGACY_SLACK_ACTIVE_APP_INDEX = 'slack_active_app';
const OWNER_INDEX_NAME = 'partition_1_appId_1';
const INDEX_NOT_FOUND = 27;
const NAMESPACE_NOT_FOUND = 26;

export interface SlackWorkspaceAppIndexMigrationResult {
  ownerIndex: boolean;
  legacyIndex: boolean;
  backfilledOwners: number;
}

async function listIndexes(
  connection: Connection,
  collectionName: string,
): Promise<Array<{
  name?: string;
  unique?: boolean;
  sparse?: boolean;
  key: Record<string, unknown>;
  partialFilterExpression?: unknown;
}> | null> {
  try {
    return (await connection.db!.collection(collectionName).indexes()) as Array<{
      name?: string;
      unique?: boolean;
      sparse?: boolean;
      key: Record<string, unknown>;
      partialFilterExpression?: unknown;
    }>;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === NAMESPACE_NOT_FOUND) {
      return null;
    }
    throw error;
  }
}

function isOwnerConstraint(index: {
  unique?: boolean;
  sparse?: boolean;
  key: Record<string, unknown>;
  partialFilterExpression?: unknown;
}): boolean {
  const keys = Object.keys(index.key);
  return (
    Boolean(index.unique) &&
    keys.length === 2 &&
    keys[0] === 'partition' &&
    index.key.partition === 1 &&
    keys[1] === 'appId' &&
    index.key.appId === 1 &&
    !index.sparse &&
    !index.partialFilterExpression
  );
}

/**
 * Retires the legacy single-active-workspace-per-app index (`slack_active_app`) once every server
 * enforces single-tenant app ownership via `#owner` rows in `slackinstallgenerations`.
 *
 * Run only after draining older replicas that rely on `slack_active_app` to serialize cross-tenant
 * installations. Builds and verifies the `#owner` uniqueness constraint and backfills active app
 * owner records before dropping `slack_active_app`.
 */
export async function migrateSlackWorkspaceAppIndex(
  connection: Connection,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<SlackWorkspaceAppIndexMigrationResult> {
  const workspaces = connection.db!.collection('slackworkspaces');
  const generations = connection.db!.collection('slackinstallgenerations');

  const workspaceIndexes = await listIndexes(connection, 'slackworkspaces');
  const generationIndexes = await listIndexes(connection, 'slackinstallgenerations');

  if (workspaceIndexes) {
    if (
      workspaceIndexes.some(
        (index) =>
          index.unique &&
          Object.keys(index.key).length === 1 &&
          index.key.appId === 1 &&
          index.name !== LEGACY_SLACK_ACTIVE_APP_INDEX,
      )
    ) {
      throw new Error(
        'Unexpected global Slack active-app index on slackworkspaces; inspect before migrating',
      );
    }
  }

  const legacy = workspaceIndexes?.find((index) => index.name === LEGACY_SLACK_ACTIVE_APP_INDEX);
  if (
    legacy &&
    (Object.keys(legacy.key).length !== 1 || legacy.key.appId !== 1 || !legacy.unique)
  ) {
    throw new Error(
      'Unexpected slackworkspaces.slack_active_app definition; inspect before migrating',
    );
  }

  const existingOwnerIndex = generationIndexes?.find(isOwnerConstraint);

  const activeOwners = new Map<string, string>();
  if (workspaceIndexes) {
    const activeRows = await workspaces
      .find({ status: 'active' }, { projection: { appId: 1, tenantId: 1 } })
      .toArray();
    for (const row of activeRows) {
      const appId = String(row.appId);
      const ownerTenant = typeof row.tenantId === 'string' && row.tenantId ? row.tenantId : '_';
      const previous = activeOwners.get(appId);
      if (previous && previous !== ownerTenant) {
        throw new Error(
          `Multiple tenants hold active workspaces for Slack app ${appId}; resolve before migrating`,
        );
      }
      activeOwners.set(appId, ownerTenant);
    }
  }

  const existingOwners = new Map<string, { ownerTenant?: string; unchecked?: boolean }>();
  if (generationIndexes && activeOwners.size > 0) {
    const rows = await generations
      .find(
        {
          partition: SLACK_APP_OWNER_PARTITION,
          appId: { $in: [...activeOwners.keys()] },
        },
        { projection: { appId: 1, ownerTenant: 1, unchecked: 1 } },
      )
      .toArray();
    for (const row of rows) {
      existingOwners.set(String(row.appId), {
        ownerTenant: typeof row.ownerTenant === 'string' ? row.ownerTenant : undefined,
        unchecked: Boolean(row.unchecked),
      });
    }
  }

  let backfilledOwners = 0;
  for (const [appId, ownerTenant] of activeOwners) {
    const current = existingOwners.get(appId);
    if (current?.ownerTenant && current.ownerTenant !== ownerTenant) {
      throw new Error(
        `Slack app ${appId} owner record conflicts with active workspace tenant; inspect before migrating`,
      );
    }
    if (!current || current.ownerTenant !== ownerTenant || current.unchecked) {
      backfilledOwners += 1;
    }
  }

  if (dryRun) {
    return {
      ownerIndex: Boolean(existingOwnerIndex),
      legacyIndex: Boolean(legacy),
      backfilledOwners,
    };
  }

  if (!existingOwnerIndex) {
    await buildIndexWithRetry(
      () =>
        generations.createIndex(
          { partition: 1, appId: 1 },
          { unique: true, name: OWNER_INDEX_NAME },
        ),
      `createIndex(slackinstallgenerations.${OWNER_INDEX_NAME})`,
    );
  }
  const verifiedOwnerIndexes = await listIndexes(connection, 'slackinstallgenerations');
  if (!verifiedOwnerIndexes?.some(isOwnerConstraint)) {
    throw new Error('Slack app owner replacement constraint was not verified');
  }

  let writtenOwners = 0;
  for (const [appId, ownerTenant] of activeOwners) {
    const current = existingOwners.get(appId);
    if (current && current.ownerTenant === ownerTenant && !current.unchecked) {
      continue;
    }
    if (!current) {
      try {
        await generations.insertOne({
          partition: SLACK_APP_OWNER_PARTITION,
          appId,
          ownerTenant,
          revision: nanoid(),
          writes: 1,
        });
        writtenOwners += 1;
        continue;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 11000) {
          throw error;
        }
        const raced = await generations.findOne(
          { partition: SLACK_APP_OWNER_PARTITION, appId },
          { projection: { ownerTenant: 1, unchecked: 1 } },
        );
        if (raced?.ownerTenant !== ownerTenant) {
          throw new Error(
            `Slack app ${appId} owner record conflicts with active workspace tenant; inspect before migrating`,
          );
        }
        if (raced.unchecked) {
          await generations.updateOne(
            { partition: SLACK_APP_OWNER_PARTITION, appId, ownerTenant },
            { $unset: { unchecked: 1, claimExpiresAt: 1 } },
          );
          writtenOwners += 1;
        }
        continue;
      }
    }
    const updated = await generations.updateOne(
      {
        partition: SLACK_APP_OWNER_PARTITION,
        appId,
        $or: [{ ownerTenant }, { ownerTenant: { $exists: false } }],
      },
      {
        $set: { ownerTenant },
        $unset: { unchecked: 1, claimExpiresAt: 1 },
      },
    );
    if (!updated.matchedCount) {
      throw new Error(
        `Slack app ${appId} owner record changed during migration; inspect before retrying`,
      );
    }
    writtenOwners += 1;
  }

  if (workspaceIndexes) {
    const recheckRows = await workspaces
      .find({ status: 'active' }, { projection: { appId: 1, tenantId: 1 } })
      .toArray();
    const recheckOwners = new Map<string, string>();
    for (const row of recheckRows) {
      const appId = String(row.appId);
      const ownerTenant = typeof row.tenantId === 'string' && row.tenantId ? row.tenantId : '_';
      const previous = recheckOwners.get(appId);
      if (previous && previous !== ownerTenant) {
        throw new Error(
          `Multiple tenants hold active workspaces for Slack app ${appId}; resolve before migrating`,
        );
      }
      recheckOwners.set(appId, ownerTenant);
    }
    if (recheckOwners.size > 0) {
      const ownerRows = await generations
        .find(
          {
            partition: SLACK_APP_OWNER_PARTITION,
            appId: { $in: [...recheckOwners.keys()] },
          },
          { projection: { appId: 1, ownerTenant: 1 } },
        )
        .toArray();
      const recorded = new Map(ownerRows.map((row) => [String(row.appId), row.ownerTenant]));
      for (const [appId, ownerTenant] of recheckOwners) {
        if (recorded.get(appId) !== ownerTenant) {
          throw new Error(
            `Active Slack app ${appId} changed during migration; retry after draining older replicas`,
          );
        }
      }
    }
  }

  if (legacy) {
    try {
      await buildIndexWithRetry(
        () => workspaces.dropIndex(LEGACY_SLACK_ACTIVE_APP_INDEX),
        `dropIndex(slackworkspaces.${LEGACY_SLACK_ACTIVE_APP_INDEX})`,
      );
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== INDEX_NOT_FOUND) {
        throw error;
      }
    }
    const finalWorkspaceIndexes = await listIndexes(connection, 'slackworkspaces');
    if (finalWorkspaceIndexes?.some((index) => index.name === LEGACY_SLACK_ACTIVE_APP_INDEX)) {
      throw new Error('Legacy Slack active-app index is still present');
    }
  }

  return {
    ownerIndex: true,
    legacyIndex: false,
    backfilledOwners: writtenOwners,
  };
}
