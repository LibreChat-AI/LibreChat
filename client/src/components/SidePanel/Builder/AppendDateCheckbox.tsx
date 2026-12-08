import { Checkbox, InfoHoverCard } from '@librechat/client';
import { Control, Controller, UseFormSetValue, UseFormGetValues } from 'react-hook-form';
import type { AssistantForm } from '~/common';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';

interface AppendDateCheckboxProps {
  control: Control<AssistantForm>;
  setValue: UseFormSetValue<AssistantForm>;
  getValues: UseFormGetValues<AssistantForm>;
}

export default function AppendDateCheckbox({ control, setValue }: AppendDateCheckboxProps) {
  const localize = useLocalize();

  const handleChange = (checked: boolean) => {
    setValue('append_current_datetime', checked, {
      shouldDirty: true,
    });
  };

  return (
    <div className="mb-6">
      <div className="flex items-center">
        <Controller
          name="append_current_datetime"
          control={control}
          render={({ field }) => (
            <Checkbox
              {...field}
              id="append_current_datetime"
              checked={field.value}
              onCheckedChange={handleChange}
              className="relative float-start me-2 inline-flex cursor-pointer"
              value={field.value.toString()}
              aria-labelledby="append-date-label"
            />
          )}
        />
        <div className="flex items-center space-x-2">
          <label
            id="append-date-label"
            htmlFor="append_current_datetime"
            className="form-check-label text-text-primary w-full cursor-pointer"
          >
            {localize('com_assistants_append_date')}
          </label>
          <InfoHoverCard side={ESide.Top} text={localize('com_assistants_append_date_tooltip')} />
        </div>
      </div>
    </div>
  );
}
