import { Input } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { PromptValues } from './values';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import { ONELINER_MAX_LENGTH } from './values';
import { useLocalize } from '~/hooks';

/** The prompt's name and the one line that says what it is for. Each message shares its
 *  label's line, so a field never moves when one appears or clears. */
export default function Fields({ readOnly }: { readOnly: boolean }) {
  const localize = useLocalize();
  const {
    control,
    formState: { errors },
  } = useFormContext<PromptValues>();
  return (
    <div className="flex flex-col gap-4">
      <Controller
        name="name"
        control={control}
        rules={{
          validate: (value) => value.trim() !== '' || localize('com_ui_prompt_name_required'),
        }}
        render={({ field }) => (
          <div className="flex min-w-0 flex-col gap-1">
            <FieldLabel
              htmlFor="prompt-name"
              label={localize('com_ui_name')}
              required={true}
              error={errors.name?.message}
              errorId="prompt-name-error"
            />
            <Input
              {...field}
              id="prompt-name"
              type="text"
              autoComplete="off"
              readOnly={readOnly}
              placeholder={localize('com_ui_prompt_name_placeholder')}
              aria-required={true}
              aria-invalid={errors.name != null}
              aria-describedby={errors.name ? 'prompt-name-error' : undefined}
            />
          </div>
        )}
      />
      <Controller
        name="oneliner"
        control={control}
        render={({ field }) =>
          readOnly && field.value === '' ? (
            <></>
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="prompt-oneliner" label={localize('com_ui_description')} />
              <Input
                {...field}
                id="prompt-oneliner"
                type="text"
                autoComplete="off"
                maxLength={ONELINER_MAX_LENGTH}
                readOnly={readOnly}
                placeholder={localize('com_ui_prompt_description_placeholder')}
              />
            </div>
          )
        }
      />
    </div>
  );
}
