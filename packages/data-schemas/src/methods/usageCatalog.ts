import {
  Constants,
  PrincipalType,
  ResourceType,
  usageKinds,
  normalizeServerName,
} from 'librechat-data-provider';
import type { UsageKind, UsageItem } from 'librechat-data-provider';
import type { PipelineStage } from 'mongoose';
import { OWNER_ACL_PERMISSION_BIT_SUPERSETS, createAclEntryMethods } from './aclEntry';
import { createPromptGroupModel } from '~/models/promptGroup';
import { createMCPServerModel } from '~/models/mcpServer';
import { createSkillModel } from '~/models/skill';
import { createAgentModel } from '~/models/agent';
import { usagePartition } from './usageScope';

export type Catalog = {
  tenantId: string | undefined;
  configured: readonly string[];
};
type Key = Pick<UsageItem, 'kind' | 'itemId'>;
type Entry = UsageItem & { resourceId?: string };

const resources = {
  skill: ResourceType.SKILL,
  prompt: ResourceType.PROMPTGROUP,
  mcp: ResourceType.MCPSERVER,
  agent: ResourceType.AGENT,
};

/** The names a tool's server can have. Both halves of a tool's name may hold the delimiter. */
export function endings(tool: string): string[] {
  const delimiter = Constants.mcp_delimiter;
  const names: string[] = [];
  // Adjacent delimiters can share an underscore, as in lookup_mcp_mcp_Library.
  for (let i = tool.indexOf(delimiter); i !== -1; i = tool.indexOf(delimiter, i + 1)) {
    names.push(tool.slice(i + delimiter.length));
  }
  return names;
}

export function usageCatalog(mongoose: typeof import('mongoose')): {
  resolveUsageItem(input: Catalog & Key & { ownerId?: string }): Promise<UsageItem | null>;
  names(scope: Catalog, keys: Key[]): Promise<Map<string, string>>;
  /** The agents of the tenant among these, by id. */
  agentNames(scope: Catalog, ids: string[]): Promise<Map<string, string>>;
  /** The configured servers, and the tenant's stored ones that these tools may belong to. */
  serverNames(scope: Catalog & { agentId?: string }, tools: string[]): Promise<string[]>;
  liveStages(scope: Catalog, kind: UsageKind): PipelineStage[];
} {
  const acl = createAclEntryMethods(mongoose);
  async function lookup(scope: Catalog, kind: UsageKind, ids: string[]): Promise<Entry[]> {
    const tenantId = usagePartition(scope.tenantId);
    if (!ids.length) return [];
    if (kind === 'agent') {
      const agents = await createAgentModel(mongoose)
        .find({ tenantId, id: { $in: ids } })
        .select('id name')
        .read('primary')
        .lean();
      return agents.map(({ _id, id, name }) => ({
        kind,
        itemId: id,
        name: name || id,
        resourceId: String(_id),
      }));
    }
    const filter = {
      tenantId,
      _id: { $in: ids.filter((id) => mongoose.isObjectIdOrHexString(id)) },
    };
    if (kind === 'skill') {
      const skills = await createSkillModel(mongoose)
        .find({ ...filter, deletingAt: { $exists: false } })
        .select('name displayTitle')
        .read('primary')
        .lean();
      return skills.map(({ _id, name, displayTitle }) => ({
        kind,
        itemId: String(_id),
        name: displayTitle || name,
        resourceId: String(_id),
      }));
    }
    if (kind === 'prompt') {
      const prompts = await createPromptGroupModel(mongoose)
        .find(filter)
        .select('name')
        .read('primary')
        .lean();
      return prompts.map(({ _id, name }) => ({
        kind,
        itemId: String(_id),
        name,
        resourceId: String(_id),
      }));
    }
    const servers = await createMCPServerModel(mongoose)
      .find(filter)
      .select('serverName listingId')
      .read('primary')
      .lean();
    const entries: Entry[] = servers.map(({ _id, serverName, listingId }) => ({
      kind,
      itemId: String(_id),
      name: serverName,
      resourceId: listingId ? undefined : String(_id),
    }));
    const keys = new Set(ids);
    for (const name of scope.configured) {
      const itemId = 'config:' + name;
      if (keys.has(itemId)) entries.push({ kind, itemId, name });
    }
    return entries;
  }

  async function resolveUsageItem(
    input: Catalog & Key & { ownerId?: string },
  ): Promise<UsageItem | null> {
    const { kind, itemId, ownerId } = input;
    const [item] = await lookup(input, kind, [itemId]);
    if (!item) return null;
    if (ownerId != null) {
      if (!item.resourceId || !mongoose.isObjectIdOrHexString(ownerId)) return null;
      // Only a live, direct user ownership grant includes author analytics. It
      // must include VIEW. Display authors and group grants confer no ownership.
      const entries = await acl.findEntriesByPrincipalsAndResource(
        [{ principalType: PrincipalType.USER, principalId: new mongoose.Types.ObjectId(ownerId) }],
        resources[kind],
        item.resourceId,
        undefined,
        true,
      );
      if (
        !entries.some(
          (entry) =>
            (entry.tenantId ?? null) === (input.tenantId ?? null) &&
            OWNER_ACL_PERMISSION_BIT_SUPERSETS.includes(entry.permBits),
        )
      )
        return null;
    }
    return { kind, itemId: item.itemId, name: item.name };
  }

  async function names(scope: Catalog, keys: Key[]) {
    const batches = await Promise.all(
      usageKinds.map((kind) =>
        lookup(
          scope,
          kind,
          keys.filter((key) => key.kind === kind).map((key) => key.itemId),
        ),
      ),
    );
    return new Map(batches.flat().map((item) => [item.kind + ':' + item.itemId, item.name]));
  }

  async function agentNames(scope: Catalog, ids: string[]) {
    const agents = await lookup(scope, 'agent', ids);
    return new Map(agents.map(({ itemId, name }) => [itemId, name]));
  }

  async function serverNames(scope: Catalog & { agentId?: string }, tools: string[]) {
    const names = [...new Set(tools.flatMap(endings))];
    if (!names.length) return [];
    const stored = await createMCPServerModel(mongoose)
      .find({
        tenantId: usagePartition(scope.tenantId),
        normalizedServerName: { $in: names },
      })
      .select(scope.agentId ? 'normalizedServerName' : 'serverName')
      .lean();
    if (scope.agentId) {
      // Only return suffixes already in the selected calls. A display alias can be private.
      const candidates = new Set(names);
      return [
        ...scope.configured.map(normalizeServerName).filter((name) => candidates.has(name)),
        ...stored.map(({ normalizedServerName }) => normalizedServerName),
      ];
    }
    return [...scope.configured, ...stored.map(({ serverName }) => serverName)];
  }

  // The simple lookup form also works on DocumentDB. Joining by agent id
  // can match another tenant, so require a live match in this partition.
  function liveStages(scope: Catalog, kind: UsageKind): PipelineStage[] {
    const models = {
      skill: createSkillModel,
      prompt: createPromptGroupModel,
      mcp: createMCPServerModel,
      agent: createAgentModel,
    };
    const { collection } = models[kind](mongoose);
    const stages: PipelineStage[] = [];
    if (kind !== 'agent') {
      stages.push({
        $addFields: {
          resource: { $convert: { input: '$itemId', to: 'objectId', onError: null, onNull: null } },
        },
      });
    }
    const active = {
      matches: {
        $elemMatch: {
          tenantId: usagePartition(scope.tenantId),
          ...(kind === 'skill' && { deletingAt: { $exists: false } }),
        },
      },
    };
    stages.push(
      {
        $lookup: {
          from: collection.name,
          localField: kind === 'agent' ? 'itemId' : 'resource',
          foreignField: kind === 'agent' ? 'id' : '_id',
          as: 'matches',
        },
      },
      {
        $match:
          kind === 'mcp'
            ? {
                $or: [
                  active,
                  { itemId: { $in: scope.configured.map((name) => 'config:' + name) } },
                ],
              }
            : active,
      },
    );
    return stages;
  }

  return { resolveUsageItem, names, agentNames, serverNames, liveStages };
}
