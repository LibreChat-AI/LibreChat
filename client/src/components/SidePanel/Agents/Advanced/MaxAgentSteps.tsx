import { useFormContext, Controller } from 'react-hook-form';
import { InfoHoverCard, InputNumber, Label } from '@librechat/client';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useAgentPanelContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { cn } from '~/utils';

/** A configured step limit from `endpoints.agents`, or undefined when unset or unusable. */
function stepLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

export default function MaxAgentSteps() {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  /** On the agent's page the number stands on the line of its label. */
  const page = useWorkspace();
  const system = localize('com_nav_theme_system');
  const { agentsConfig } = useAgentPanelContext();
  const max = stepLimit(agentsConfig?.maxRecursionLimit);
  /* Match resolveRecursionLimit when the agent inherits the system setting. */
  const limit = Math.min(stepLimit(agentsConfig?.recursionLimit) ?? 50, max ?? Infinity);

  const field = (
    <Controller
      name="recursion_limit"
      control={control}
      render={({ field }) => (
        <InputNumber
          id="recursion_limit"
          variant={page ? 'field' : 'default'}
          inputMode="numeric"
          min={1}
          max={max}
          precision={0}
          value={field.value ?? null}
          onChange={field.onChange}
          stepBase={limit}
          placeholder={system}
          aria-label={localize('com_ui_agent_recursion_limit')}
          className={
            page
              ? 'col-start-1 row-start-1 h-full min-h-9 min-w-0 [contain:inline-size] max-md:min-h-11'
              : 'h-9 w-full'
          }
        />
      )}
    />
  );

  return (
    <div
      data-agent-limit={page ? '' : undefined}
      className={
        page
          ? 'flex flex-wrap items-center gap-x-3 gap-y-1 max-md:gap-x-1'
          : 'flex flex-col gap-1.5'
      }
    >
      <div className={cn('flex items-center gap-1.5', page && 'min-w-0 grow max-md:gap-0')}>
        <Label
          htmlFor="recursion_limit"
          className={cn('w-auto font-medium', page ? 'text-sm' : 'text-1xs')}
        >
          {localize('com_ui_agent_recursion_limit')}
        </Label>
        <InfoHoverCard
          side={ESide.Top}
          text={localize('com_ui_agent_recursion_limit_help', { count: limit })}
          label={
            page
              ? localize('com_ui_more_info_about', {
                  label: localize('com_ui_agent_recursion_limit'),
                })
              : localize('com_ui_more_info')
          }
        />
      </div>
      {page ? (
        <div data-agent-steps="" className="ms-auto grid max-w-full min-w-32 max-md:min-w-40">
          {/* Reserve the translated placeholder plus both step targets even after a value is set. */}
          <span
            aria-hidden="true"
            className="text-text-secondary pointer-events-none invisible col-start-1 row-start-1 self-center px-9 py-1 text-center text-sm wrap-anywhere max-md:px-13"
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
