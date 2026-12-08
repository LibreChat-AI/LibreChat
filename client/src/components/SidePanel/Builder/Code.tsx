import { Capabilities } from 'librechat-data-provider';
import { Checkbox, InfoHoverCard } from '@librechat/client';
import { useFormContext, Controller } from 'react-hook-form';
import type { AssistantForm } from '~/common';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';

export default function Code({ version }: { version: number | string }) {
  const localize = useLocalize();
  const methods = useFormContext<AssistantForm>();
  const { control } = methods;

  return (
    <div className="flex items-center">
      <Controller
        name={Capabilities.code_interpreter}
        control={control}
        render={({ field }) => (
          <Checkbox
            {...field}
            id={Capabilities.code_interpreter}
            checked={field.value}
            onCheckedChange={field.onChange}
            className="relative float-start me-2 inline-flex cursor-pointer"
            value={field.value.toString()}
            aria-labelledby={`${Capabilities.code_interpreter}-label`}
          />
        )}
      />
      <div className="flex items-center space-x-2">
        <label
          id={`${Capabilities.code_interpreter}-label`}
          className="form-check-label text-text-primary w-full cursor-pointer"
          htmlFor={Capabilities.code_interpreter}
        >
          {localize('com_assistants_code_interpreter')}
        </label>
        {version == 2 && (
          <InfoHoverCard side={ESide.Top} text={localize('com_assistants_code_interpreter_info')} />
        )}
      </div>
    </div>
  );
}
