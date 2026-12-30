import { CALLER_DEFAULTS } from 'librechat-data-provider';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { ToggleSetting } from './ui';
import { cn } from '~/utils';

/** What the people and programs that use the agent may change. Untouched, a switch shows the
 *  default and saves nothing. */
export default function Callers() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const page = useWorkspace();

  return (
    <fieldset className="flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend
        className={cn(
          'text-text-primary block w-full p-0 font-medium',
          page ? 'mb-2 text-sm' : 'text-1xs mb-1.5',
        )}
      >
        {localize('com_ui_agent_callers')}
      </legend>
      <Controller
        name="allow_parameter_overrides"
        control={control}
        render={({ field }) => (
          <ToggleSetting
            id="agent-allow-parameters"
            label={localize('com_ui_agent_callers_parameters')}
            checked={field.value ?? CALLER_DEFAULTS.parameters}
            onCheckedChange={field.onChange}
            info={<p>{localize('com_ui_agent_callers_parameters_info')}</p>}
          />
        )}
      />
      <Controller
        name="allow_caller_instructions"
        control={control}
        render={({ field }) => (
          <ToggleSetting
            id="agent-allow-instructions"
            label={localize('com_ui_agent_callers_instructions')}
            checked={field.value ?? CALLER_DEFAULTS.instructions}
            onCheckedChange={field.onChange}
            info={<p>{localize('com_ui_agent_callers_instructions_info')}</p>}
          />
        )}
      />
    </fieldset>
  );
}
