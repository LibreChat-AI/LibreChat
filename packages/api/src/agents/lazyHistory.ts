import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import type {
  ResolveAlwaysApplySkillsParams,
  ResolvedAlwaysApplySkill,
  ResolvedSkillCatalog,
  TListSkillsByAccess,
} from './skills';
import {
  resolveAgentScopedSkillIds,
  hasSelectedSkills,
  resolveAlwaysApplySkills,
  resolveSkillCatalog,
  visibleSkillIds,
} from './skills';
import { agentHasInlineMemoryTools } from './memory';
import { buildHistoricalToolNames } from './tools';

type LazyHistoryAgent = Pick<
  Agent,
  'id' | 'skills' | 'skills_enabled' | 'skills_scope' | 'tools' | 'tool_options'
>;

export interface LazyAgentHistoryCapabilities {
  deferredToolsAvailable: boolean;
  programmaticToolsAvailable: boolean;
  backgroundToolsAvailable: boolean;
}

export interface CreateLazyAgentHistoryResolverParams extends LazyAgentHistoryCapabilities {
  accessibleSkillIds: Types.ObjectId[];
  /** Set when others read the answer, see `visibleSkillIds`. */
  sharedSkillIds?: Types.ObjectId[];
  editableSkillIds: Types.ObjectId[];
  skillsCapabilityEnabled: boolean;
  ephemeralSkillsToggle: boolean;
  userId?: string;
  userRole?: string;
  skillStates?: Record<string, boolean>;
  defaultActiveOnShare?: boolean;
  maxCatalogSkills?: number;
  listSkillsByAccess?: TListSkillsByAccess;
  listAlwaysApplySkills?: ResolveAlwaysApplySkillsParams['listAlwaysApplySkills'];
  getAccessibleMcpServerNames?: (userId?: string, role?: string) => Promise<string[]>;
  configuredMcpServerNames?: readonly string[];
  canAuthorSkillFiles?: (params: {
    agent: LazyHistoryAgent;
    scopedEditableSkillIds: Types.ObjectId[];
  }) => boolean;
}

export interface LazyAgentHistoryMetadata {
  alwaysApplySkillPrimes: ResolvedAlwaysApplySkill[];
  historicalToolNames: string[];
  historicalMcpServerNames: string[];
  skillAuthoringAvailable: boolean;
}

export interface LazyAgentHistoryResolver {
  resolve(params: {
    agent: LazyHistoryAgent;
    codeExecutionAvailable: boolean;
    memoryAvailable: boolean;
  }): Promise<LazyAgentHistoryMetadata>;
}

/** Two agents share a result only when both or neither had these skills selected by its author. */
function skillScopeKey(ids: readonly Types.ObjectId[], selectedByAgent: boolean): string {
  const scope = ids
    .map((skillId) => skillId.toString())
    .sort()
    .join(':');
  return `${selectedByAgent}:${scope}`;
}

/**
 * Creates one request-scoped lazy-history policy resolver.
 *
 * The resolver owns Skill activation/catalog policy, per-scope query caching,
 * MCP name auditing, and capability-to-tool expansion so the legacy host only
 * wires request dependencies and consumes typed metadata.
 */
export function createLazyAgentHistoryResolver(
  params: CreateLazyAgentHistoryResolverParams,
): LazyAgentHistoryResolver {
  const alwaysApplyByScope = new Map<string, Promise<ResolvedAlwaysApplySkill[]>>();
  const catalogByScope = new Map<string, Promise<ResolvedSkillCatalog>>();
  let mcpServerNames: Promise<string[]> | undefined;

  const resolveAlwaysApply = (scopedSkillIds: Types.ObjectId[], selectedByAgent: boolean) => {
    if (scopedSkillIds.length === 0 || !params.listAlwaysApplySkills) {
      return Promise.resolve([]);
    }
    const key = skillScopeKey(scopedSkillIds, selectedByAgent);
    let resolution = alwaysApplyByScope.get(key);
    if (!resolution) {
      resolution = resolveAlwaysApplySkills({
        listAlwaysApplySkills: params.listAlwaysApplySkills,
        accessibleSkillIds: scopedSkillIds,
        userId: params.userId,
        skillStates: params.skillStates,
        defaultActiveOnShare: params.defaultActiveOnShare,
        selectedByAgent,
      });
      alwaysApplyByScope.set(key, resolution);
    }
    return resolution;
  };

  const resolveCatalog = (scopedSkillIds: Types.ObjectId[], selectedByAgent: boolean) => {
    const key = skillScopeKey(scopedSkillIds, selectedByAgent);
    let resolution = catalogByScope.get(key);
    if (!resolution) {
      resolution = resolveSkillCatalog({
        accessibleSkillIds: scopedSkillIds,
        listSkillsByAccess: params.listSkillsByAccess,
        userId: params.userId,
        skillStates: params.skillStates,
        defaultActiveOnShare: params.defaultActiveOnShare,
        selectedByAgent,
        maxCatalogSkills: params.maxCatalogSkills,
      });
      catalogByScope.set(key, resolution);
    }
    return resolution;
  };

  const resolveMcpServerNames = () => {
    mcpServerNames ??= Promise.resolve(
      params.getAccessibleMcpServerNames?.(params.userId, params.userRole) ?? [],
    )
      .then((names) => [...new Set([...(names ?? []), ...(params.configuredMcpServerNames ?? [])])])
      .catch((error) => {
        logger.warn(
          '[createLazyAgentHistoryResolver] Failed to resolve MCP names for lazy history normalization:',
          error,
        );
        return [...new Set(params.configuredMcpServerNames ?? [])];
      });
    return mcpServerNames;
  };

  return {
    async resolve({ agent, codeExecutionAvailable, memoryAvailable }) {
      const scopedSkillIds = resolveAgentScopedSkillIds({
        agent,
        accessibleSkillIds: visibleSkillIds(agent, params),
        skillsCapabilityEnabled: params.skillsCapabilityEnabled,
        ephemeralSkillsToggle: params.ephemeralSkillsToggle,
      });
      const scopedEditableSkillIds = resolveAgentScopedSkillIds({
        agent,
        accessibleSkillIds: params.editableSkillIds,
        skillsCapabilityEnabled: params.skillsCapabilityEnabled,
        ephemeralSkillsToggle: params.ephemeralSkillsToggle,
      });
      const selectedByAgent = hasSelectedSkills(agent);
      const [alwaysApplySkillPrimes, catalog] = await Promise.all([
        resolveAlwaysApply(scopedSkillIds, selectedByAgent),
        resolveCatalog(scopedSkillIds, selectedByAgent),
      ]);
      const configuredAndSkillToolNames = [
        ...(agent.tools ?? []),
        ...alwaysApplySkillPrimes.flatMap((prime) => prime.allowedTools ?? []),
      ];
      const historicalMcpServerNames = configuredAndSkillToolNames.some((name) =>
        name.includes(Constants.mcp_delimiter),
      )
        ? await resolveMcpServerNames()
        : [];
      const skillAuthoringAvailable =
        params.canAuthorSkillFiles?.({ agent, scopedEditableSkillIds }) === true;

      return {
        alwaysApplySkillPrimes,
        historicalMcpServerNames,
        skillAuthoringAvailable,
        historicalToolNames: Array.from(
          buildHistoricalToolNames({
            configuredToolNames: agent.tools,
            alwaysApplyToolNames: alwaysApplySkillPrimes.flatMap(
              (prime) => prime.allowedTools ?? [],
            ),
            toolOptions: agent.tool_options,
            rawMcpServerNames: historicalMcpServerNames,
            codeExecutionAvailable,
            memoryAvailable: memoryAvailable && agentHasInlineMemoryTools(agent),
            skillsAvailable: catalog.listedSkills.length > 0,
            skillFileAccessAvailable: catalog.usable,
            skillAuthoringAvailable,
            deferredToolsAvailable: params.deferredToolsAvailable,
            programmaticToolsAvailable: params.programmaticToolsAvailable,
            backgroundToolsAvailable: params.backgroundToolsAvailable,
          }),
        ),
      };
    },
  };
}
