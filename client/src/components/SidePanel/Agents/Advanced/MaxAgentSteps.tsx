import { useFormContext, Controller } from 'react-hook-form';
import { InfoHoverCard, InputNumber, Label } from '@librechat/client';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useAgentPanelContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { cn } from '~/utils';

export default function MaxAgentSteps() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  /** On the agent's page the number stands on the line of its label. */
  const page = useWorkspace();
  const system = localize('com_nav_theme_system');
  const { agentsConfig } = useAgentPanelContext();
  /* Match resolveRecursionLimit when the agent inherits the system setting. */
  const limit = Math.min(
    agentsConfig?.recursionLimit ?? 50,
    agentsConfig?.maxRecursionLimit ?? Infinity,
  );

  const field = (
    <Controller
      name="recursion_limit"
      control={control}
      render={({ field }) => (
        <InputNumber
          id="recursion_limit"
          inputMode="numeric"
          min={1}
          precision={0}
          value={field.value ?? null}
          onChange={field.onChange}
          stepBase={limit}
          placeholder={system}
          aria-label={localize('com_ui_agent_recursion_limit')}
          className={page ? 'col-start-1 row-start-1 min-w-0 max-md:h-11' : 'h-9 w-full'}
        />
      )}
    />
  );

  return (
    <div className={page ? 'flex flex-wrap items-center gap-x-3 gap-y-1' : 'flex flex-col gap-1.5'}>
      <div className={cn('flex items-center gap-1.5', page && 'min-w-0 grow')}>
        <Label
          htmlFor="recursion_limit"
          className={cn('w-auto font-medium', page ? 'text-sm' : 'text-1xs')}
        >
          {localize('com_ui_agent_recursion_limit')}
        </Label>
        <InfoHoverCard
          side={ESide.Top}
          text={localize('com_ui_agent_recursion_limit_info', { 0: limit })}
          label={localize('com_ui_more_info')}
        />
      </div>
      {page ? (
        <div className="grid max-w-full min-w-32 max-md:min-w-40">
          {/* Reserve the translated placeholder plus both step targets even after a value is set. */}
          <span
            aria-hidden="true"
            className="invisible col-start-1 row-start-1 px-10 text-sm max-md:px-14"
          >
            {system}
          </span>
          {field}
        </div>
      ) : (
        field
      )}
    </div>
  );
}
