import { useId } from 'react';
import { useWatch, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import useA2ACard from '~/hooks/Agents/useA2ACard';
import { useLocalize } from '~/hooks';

function Line({ label, value, copy }: { label: string; value: string; copy: string }) {
  const id = useId();
  const localize = useLocalize();
  return (
    <section data-agent-field="identifier" className="flex min-w-0 flex-col gap-2">
      <h3 id={id} className="text-text-primary text-sm font-medium">
        {label}
      </h3>
      <SharedLinkCopyButton
        key={value}
        sharedLink={value}
        align="start"
        variant="code"
        labelledBy={id}
        copyLabel={copy}
        copiedMessage={localize('com_ui_copied')}
      />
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
