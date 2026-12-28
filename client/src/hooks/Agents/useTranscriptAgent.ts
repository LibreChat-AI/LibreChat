import { useMemo } from 'react';
import { Constants, stripAgentIdSuffix } from 'librechat-data-provider';
import type { AgentDisplay } from 'librechat-data-provider';
import { useModelSpecHandoffsQuery } from '~/data-provider/Agents/queries';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';

export type TranscriptAgentsMap = Record<string, AgentDisplay | undefined>;

/** Only preset identities load the safe preset catalog; saved-agent reads keep their existing path. */
function usePresetTargets(id: string) {
  const isPreset = id.startsWith(Constants.MODEL_SPEC_AGENT_PREFIX);
  const query = useModelSpecHandoffsQuery(isPreset);
  return isPreset ? query.data : undefined;
}

export function useTranscriptAgentsMap(agentId: string): TranscriptAgentsMap | undefined {
  const saved = useAgentsMapContext();
  const targets = usePresetTargets(stripAgentIdSuffix(agentId));
  return useMemo(() => {
    if (!targets?.length) return saved;
    const map: TranscriptAgentsMap = { ...saved };
    for (const target of targets) map[target.id] = target;
    return map;
  }, [saved, targets]);
}

export default function useTranscriptAgent(agentId: string): AgentDisplay | undefined {
  const saved = useAgentsMapContext();
  const id = stripAgentIdSuffix(agentId);
  const targets = usePresetTargets(id);
  // Match the merged map's last write without copying every saved agent per transcript row.
  const target = useMemo(() => targets?.findLast((entry) => entry.id === id), [targets, id]);
  return target ?? saved?.[id];
}
