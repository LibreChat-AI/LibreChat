import { AgentCapabilities } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { ARTIFACT_TOOLS_MARKER, isArtifactToolsConfigured } from '~/exhibit/tools/register';
import { AGENT_BUILDER_CAPABILITY_GATES, resolveAgentBuilderTools } from './builder';
import { areSchedulesConfigured } from '~/schedules/configured';
import { areEventsConfigured } from './events/configured';

/** Capabilities that switch the markers, spread into the tool service's role-gate map. */
export const MARKER_CAPABILITY_GATES: Readonly<Record<string, AgentCapabilities>> = {
  ...AGENT_BUILDER_CAPABILITY_GATES,
  [ARTIFACT_TOOLS_MARKER]: ARTIFACT_TOOLS_MARKER,
  [AgentCapabilities.schedule]: AgentCapabilities.schedule,
  [AgentCapabilities.subscribe]: AgentCapabilities.subscribe,
};

/**
 * Filters an agent's configured tools for loading. A marker stands for a group of tools that
 * initialization adds. It stays when its capability is enabled and the role may use it; every
 * other tool goes to `filter`. Order is kept.
 */
export function resolveMarkerTools({
  config,
  filter,
  ...params
}: Parameters<typeof resolveAgentBuilderTools>[0] & {
  config?: Pick<AppConfig, 'exhibits' | 'interfaceConfig' | 'endpoints'>;
}): ReturnType<typeof resolveAgentBuilderTools> & {
  artifactToolsEnabled: boolean;
  scheduleToolsEnabled: boolean;
  subscribeToolsEnabled: boolean;
} {
  let artifactToolsEnabled = false;
  let scheduleToolsEnabled = false;
  let subscribeToolsEnabled = false;
  const resolved = resolveAgentBuilderTools({
    ...params,
    filter: (tool) => {
      if (tool === AgentCapabilities.schedule) {
        const isAllowed =
          params.checkCapability(tool) && areSchedulesConfigured(config) && params.canUseTool(tool);
        scheduleToolsEnabled ||= isAllowed;
        return isAllowed;
      }
      if (tool === AgentCapabilities.subscribe) {
        const isAllowed =
          params.checkCapability(tool) && areEventsConfigured(config) && params.canUseTool(tool);
        subscribeToolsEnabled ||= isAllowed;
        return isAllowed;
      }
      if (tool !== ARTIFACT_TOOLS_MARKER) {
        return filter(tool);
      }
      const isAllowed =
        params.checkCapability(ARTIFACT_TOOLS_MARKER) &&
        isArtifactToolsConfigured(config) &&
        params.canUseTool(tool);
      artifactToolsEnabled ||= isAllowed;
      return isAllowed;
    },
  });
  return { ...resolved, artifactToolsEnabled, scheduleToolsEnabled, subscribeToolsEnabled };
}
