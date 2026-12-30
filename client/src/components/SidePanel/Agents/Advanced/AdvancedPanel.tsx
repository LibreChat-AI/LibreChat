import { labelVariants } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import Identifier from '~/components/Workspace/Page/Identifier';
import BackButton from '~/components/SidePanel/BackButton';
import { useAgentPanelContext } from '~/Providers';
import useA2ACard from '~/hooks/Agents/useA2ACard';
import SupportContact from './SupportContact';
import MaxAgentSteps from './MaxAgentSteps';
import { groupHeadingClass } from './ui';
import AgentChain from './AgentChain';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';
import Callers from './Callers';
import Visuals from './Visuals';
import { cn } from '~/utils';

export default function AdvancedPanel({
  remote = false,
}: {
  /** The agent runs on a remote agent, which has no use for step limits or a chain. */
  remote?: boolean;
}) {
  const localize = useLocalize();
  const { watch, control } = useFormContext<AgentForm>();
  const currentAgentId = watch('id');
  const chainIds = watch('agent_ids');
  const card = useA2ACard(watch('agent'));
  const identifiers = [
    ...(currentAgentId
      ? [{ name: 'com_ui_agent_id', value: currentAgentId, copy: 'com_ui_agent_id_copy' } as const]
      : []),
    ...(card
      ? [{ name: 'com_ui_agent_a2a', value: card, copy: 'com_ui_agent_a2a_copy' } as const]
      : []),
  ];

  const { setActivePanel } = useAgentPanelContext();

  return (
    <div className="mb-1 flex w-full flex-col gap-4 text-sm">
      <header className="grid grid-cols-[auto_1fr_auto] items-center gap-2 pt-1">
        <BackButton onClick={() => setActivePanel(Panel.builder)} />
        <h2 className="text-text-primary text-center text-base font-semibold">
          {localize('com_ui_advanced_settings')}
        </h2>
        <span
          aria-hidden="true"
          className="size-theme-button min-h-theme-target min-w-theme-target"
        />
      </header>

      <div className="flex flex-col gap-5 px-2 pb-2">
        {!remote && (
          <section className="flex flex-col gap-3">
            <span className={groupHeadingClass}>{localize('com_ui_essentials')}</span>
            <MaxAgentSteps />
          </section>
        )}

        {!remote && (chainIds?.length ?? 0) > 0 && (
          <Controller
            name="agent_ids"
            control={control}
            defaultValue={[]}
            render={({ field }) => <AgentChain field={field} currentAgentId={currentAgentId} />}
          />
        )}

        {!remote && <Visuals />}

        {!remote && <Callers />}

        <SupportContact />

        {identifiers.map(({ name, value, copy }) => (
          <div key={name} className="border-border-light flex items-center gap-3 border-t pt-3">
            {/* Labelled like the fields above it; the value takes whatever width is left. */}
            <span className={cn(labelVariants({ variant: 'field' }), 'text-1xs w-auto shrink-0')}>
              {localize(name)}
            </span>
            <div className="flex min-w-0 flex-1 justify-end">
              <Identifier value={value} label={localize(copy)} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
