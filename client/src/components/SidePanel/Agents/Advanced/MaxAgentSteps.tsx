import { useFormContext, Controller } from 'react-hook-form';
import { InfoHoverCard, Input, Label } from '@librechat/client';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { cn } from '~/utils';

export default function MaxAgentSteps() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  /** On the agent's page the number stands on the line of its label. */
  const page = useWorkspace();

  return (
    <div className={page ? 'flex items-center gap-3' : 'flex flex-col gap-1.5'}>
      <div className={cn('flex items-center gap-1.5', page && 'min-w-0 flex-1')}>
        <Label
          htmlFor="recursion_limit"
          className={cn('w-auto font-medium', page ? 'text-sm' : 'text-1xs')}
        >
          {localize('com_ui_agent_recursion_limit')}
        </Label>
        <InfoHoverCard
          side={ESide.Top}
          text={localize('com_ui_agent_recursion_limit_info')}
          label={localize('com_ui_more_info')}
        />
      </div>
      <Controller
        name="recursion_limit"
        control={control}
        render={({ field }) => (
          <Input
            id="recursion_limit"
            type="number"
            inputMode="numeric"
            value={field.value ?? ''}
            onChange={(e) => {
              const value = e.target.value;
              if (value === '') {
                field.onChange('');
              } else if (!isNaN(Number(value))) {
                field.onChange(Number(value));
              }
            }}
            placeholder={localize('com_nav_theme_system')}
            aria-label={localize('com_ui_agent_recursion_limit')}
            className={page ? 'w-28 shrink-0' : 'h-9 w-full'}
          />
        )}
      />
    </div>
  );
}
