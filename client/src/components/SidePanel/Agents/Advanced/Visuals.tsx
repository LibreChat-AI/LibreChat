import { AgentCapabilities } from 'librechat-data-provider';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useGetAgentsConfig, useLocalize } from '~/hooks';
import { ToggleSetting } from './ui';

/** Whether the agent may draw small visuals in its answers. On until its owner says otherwise, and
 *  not shown where the deployment has turned them off. */
export default function Visuals() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const { agentsConfig } = useGetAgentsConfig();
  if (!agentsConfig?.capabilities.includes(AgentCapabilities.visuals)) {
    return null;
  }

  return (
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
  );
}
