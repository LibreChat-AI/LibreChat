import { useEffect, useMemo } from 'react';
import { Capabilities } from 'librechat-data-provider';
import { Checkbox, InfoHoverCard } from '@librechat/client';
import { useFormContext, Controller, useWatch } from 'react-hook-form';
import type { AssistantsEndpoint } from 'librechat-data-provider';
import type { AssistantForm } from '~/common';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';
import { cn } from '~/utils';

export default function Retrieval({
  version,
  retrievalModels,
}: {
  version: number | string;
  retrievalModels: Set<string>;
  endpoint: AssistantsEndpoint;
}) {
  const localize = useLocalize();
  const methods = useFormContext<AssistantForm>();
  const { control, setValue } = methods;
  const model = useWatch({ control, name: 'model' });
  const isDisabled = useMemo(() => !retrievalModels.has(model), [model, retrievalModels]);

  useEffect(() => {
    if (model && isDisabled) {
      setValue(Capabilities.retrieval, false);
    }
  }, [model, setValue, isDisabled]);

  let hintText = '';
  if (isDisabled) {
    hintText = localize('com_assistants_non_retrieval_model');
  } else if (version == 2) {
    hintText = localize('com_assistants_file_search_info');
  }

  return (
    <div className="flex items-center">
      <Controller
        name={Capabilities.retrieval}
        control={control}
        render={({ field }) => (
          <Checkbox
            {...field}
            id={Capabilities.retrieval}
            checked={field.value}
            disabled={isDisabled}
            onCheckedChange={field.onChange}
            className="relative float-start me-2 inline-flex cursor-pointer"
            value={field.value.toString()}
            aria-labelledby={`${Capabilities.retrieval}-label`}
          />
        )}
      />
      <div className="flex items-center space-x-2">
        <label
          id={`${Capabilities.retrieval}-label`}
          className={cn(
            'form-check-label text-text-primary w-full select-none',
            isDisabled ? 'cursor-no-drop opacity-50' : 'cursor-pointer',
          )}
          htmlFor={Capabilities.retrieval}
        >
          {version == 1
            ? localize('com_assistants_retrieval')
            : localize('com_assistants_file_search')}
        </label>
        {hintText && <InfoHoverCard side={ESide.Top} text={hintText} />}
      </div>
    </div>
  );
}
