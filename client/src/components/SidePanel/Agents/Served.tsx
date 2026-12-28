import type { Agent } from 'librechat-data-provider';
import Identifier from '~/components/Workspace/Page/Identifier';
import useA2ACard from '~/hooks/Agents/useA2ACard';
import { useLocalize } from '~/hooks';

/** Where other apps reach an agent over A2A, for the dialog that decides who may call it. */
export default function Served({
  agent,
}: {
  agent: Partial<Pick<Agent, 'id' | 'sdk_runtime'>> | null | undefined;
}) {
  const localize = useLocalize();
  const url = useA2ACard(agent);
  if (!url) return null;
  return (
    <section className="border-border-light flex flex-col gap-1 border-t pt-3">
      <h3 className="text-text-primary text-sm font-medium">{localize('com_ui_agent_a2a')}</h3>
      <p className="text-text-secondary text-xs">{localize('com_ui_agent_a2a_info')}</p>
      <Identifier value={url} label={localize('com_ui_agent_a2a_copy')} />
    </section>
  );
}
