import { useWatch, useFormContext } from 'react-hook-form';
import type { ReactNode } from 'react';
import type { AgentForm } from '~/common';
import Identifier from '~/components/Workspace/Page/Identifier';
import useA2ACard from '~/hooks/Agents/useA2ACard';
import { useLocalize } from '~/hooks';

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-4">
      <h3 className="text-text-primary shrink-0 text-sm font-medium">{label}</h3>
      {children}
    </div>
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
        <Line label={localize('com_ui_agent_id')}>
          <Identifier value={id} label={localize('com_ui_agent_id_copy')} />
        </Line>
      )}
      {card && (
        <Line label={localize('com_ui_agent_a2a')}>
          <Identifier value={card} label={localize('com_ui_agent_a2a_copy')} />
        </Line>
      )}
    </>
  );
}
