import { AgentCapabilities } from 'librechat-data-provider';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useGetAgentsConfig, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { ToggleSetting } from './ui';

/** Whether the agent may draw small visuals in its answers, and whether it may draw some itself. Each
 *  is on until its owner says otherwise, and not shown where the deployment does not have it. */
export default function Visuals() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const { agentsConfig } = useGetAgentsConfig();
  const { data: startup } = useGetStartupConfig();

  return (
    <>
      {agentsConfig?.capabilities.includes(AgentCapabilities.visuals) && (
        <Controller
          name="visuals"
          control={control}
          render={({ field }) => (
            <ToggleSetting
              id="agent-visuals"
              label={localize('com_ui_agent_visuals')}
              checked={field.value ?? true}
              onCheckedChange={field.onChange}
              info={<p>{localize('com_ui_agent_visuals_info')}</p>}
            />
          )}
        />
      )}
      {startup?.customVisuals && (
        <Controller
          name="custom_visuals"
          control={control}
          render={({ field }) => (
            <ToggleSetting
              id="agent-custom-visuals"
              label={localize('com_ui_agent_custom_visuals')}
              checked={field.value ?? true}
              onCheckedChange={field.onChange}
              info={<p>{localize('com_ui_agent_custom_visuals_info')}</p>}
            />
          )}
        />
      )}
    </>
  );
}
