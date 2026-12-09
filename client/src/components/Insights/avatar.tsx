import type { TInsightsAgent } from 'librechat-data-provider';
import { renderAgentAvatar } from '~/utils';

/** An agent's avatar at icon size, the way the agent pickers draw it. */
export function agentAvatar(agent: Pick<TInsightsAgent, 'id' | 'name' | 'avatar'>) {
  return renderAgentAvatar(
    {
      id: agent.id,
      name: agent.name,
      provider: '',
      model: '',
      avatar: agent.avatar ? { filepath: agent.avatar, source: '' } : null,
    },
    { size: 'icon', showBorder: false },
  );
}
