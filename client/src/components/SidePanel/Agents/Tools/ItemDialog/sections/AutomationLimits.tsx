import { useId } from 'react';
import { Input, Label } from '@librechat/client';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  AgentCapabilities,
  SCHEDULES_PER_CHAT,
  automationLimitsSchema,
} from 'librechat-data-provider';
import type { TAutomationLimits } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm } from '~/common';
import { useGetAgentsConfig, useLocalize } from '~/hooks';

type Limit = keyof TAutomationLimits;
type Capability = AgentCapabilities.schedule | AgentCapabilities.subscribe;

interface Field {
  key: Limit;
  label: TranslationKeys;
  strictest: 'low' | 'high';
  /** What counts where neither the operator nor the agent sets it, unless the server says. */
  fallback?: number;
}

const FIELDS: Record<Capability, Field[]> = {
  [AgentCapabilities.schedule]: [
    {
      key: 'maxPerChat',
      label: 'com_agents_automation_max_per_chat',
      strictest: 'low',
      fallback: SCHEDULES_PER_CHAT,
    },
    {
      key: 'minIntervalMinutes',
      label: 'com_agents_automation_min_interval',
      strictest: 'high',
      fallback: 1,
    },
    { key: 'maxDays', label: 'com_agents_automation_max_ahead', strictest: 'low' },
  ],
  [AgentCapabilities.subscribe]: [
    { key: 'maxPerChat', label: 'com_agents_automation_max_followed', strictest: 'low' },
    { key: 'maxDays', label: 'com_agents_automation_max_days', strictest: 'low' },
    { key: 'maxPerHour', label: 'com_agents_automation_max_per_hour', strictest: 'low' },
  ],
};

/**
 * The limits of an agent that makes automations from a chat, kept with the options of the
 * capability's tools. An empty field leaves the limit to the operator, whose own the agent can
 * only tighten, so each field takes no looser value.
 */
export default function AutomationLimits({ capability }: { capability: Capability }) {
  const id = useId();
  const localize = useLocalize();
  const { agentsConfig } = useGetAgentsConfig();
  const { control, getValues, setValue } = useFormContext<AgentForm>();
  const limits = useWatch({ control, name: 'tool_options' })?.[capability]?.limits;
  const operator: TAutomationLimits | undefined = agentsConfig?.[capability];

  const change = (key: Limit, text: string) => {
    const options = getValues('tool_options') ?? {};
    const { limits: current, ...rest } = options[capability] ?? {};
    const { [key]: _previous, ...others } = current ?? {};
    const next = { ...others, ...(text !== '' && { [key]: Number(text) }) };
    const own = { ...rest, ...(Object.keys(next).length > 0 && { limits: next }) };
    const { [capability]: _replaced, ...remaining } = options;
    setValue(
      'tool_options',
      Object.keys(own).length > 0 ? { ...remaining, [capability]: own } : remaining,
      { shouldDirty: true },
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {FIELDS[capability].map(({ key, label, strictest, fallback }) => {
        const ceiling = operator?.[key];
        const value = limits?.[key];
        const isLooser =
          value != null &&
          ceiling != null &&
          (strictest === 'low' ? value > ceiling : value < ceiling);
        const isValid = automationLimitsSchema.safeParse({ [key]: value }).success;
        const effective = ceiling ?? fallback;
        const fieldId = `${id}-${key}`;
        return (
          <div key={key} className="flex flex-col gap-1.5">
            <Label htmlFor={fieldId}>{localize(label)}</Label>
            <Input
              id={fieldId}
              type="number"
              inputMode="numeric"
              step={1}
              min={strictest === 'high' ? (ceiling ?? 1) : 1}
              max={strictest === 'low' ? ceiling : undefined}
              value={value ?? ''}
              placeholder={effective == null ? undefined : String(effective)}
              aria-invalid={!isValid || isLooser}
              aria-describedby={!isValid || isLooser ? `${fieldId}-message` : undefined}
              data-testid={`${capability}-${key}`}
              onChange={(event) => change(key, event.target.value)}
            />
            {(!isValid || isLooser) && (
              <p id={`${fieldId}-message`} role="alert" className="text-status-error text-xs">
                {isLooser
                  ? localize('com_agents_automation_looser', { 0: String(ceiling) })
                  : localize('com_agents_automation_invalid')}
              </p>
            )}
          </div>
        );
      })}
      <p className="text-text-secondary text-xs">{localize('com_agents_automation_limits_info')}</p>
    </div>
  );
}
