import { useWatch, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import Identifier from '~/components/Workspace/Page/Identifier';
import useA2ACard from '~/hooks/Agents/useA2ACard';
import { useLocalize } from '~/hooks';

function Line({ label, value, copy }: { label: string; value: string; copy: string }) {
  return (
    <section data-agent-field="identifier" className="flex min-w-0 flex-col gap-1">
      <h3 className="text-text-primary text-sm font-medium">{label}</h3>
      <Identifier field={label} value={value} label={copy} />
    </section>
  );
}

/** How the agent is named to other programs: its ID, and its A2A address where it has one. */
export default function Identifiers() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const id = useWatch({ control, name: 'id' });
  const card = useA2ACard(useWatch({ control, name: 'agent' }));
  return (
    <>
      {id && (
        <Line
          label={localize('com_ui_agent_id')}
          value={id}
          copy={localize('com_ui_agent_id_copy')}
        />
      )}
      {card && (
        <Line
          label={localize('com_ui_agent_a2a')}
          value={card}
          copy={localize('com_ui_agent_a2a_copy')}
        />
      )}
    </>
  );
}
