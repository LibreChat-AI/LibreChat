import { Input, Label, Textarea } from '@librechat/client';
import { MAX_CHAT_PROJECT_NAME_LENGTH } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import { useLocalize } from '~/hooks';

type Props = {
  formId: string;
  busy: boolean;
  name: ComponentProps<typeof Input>;
  description: ComponentProps<typeof Textarea>;
  descriptionLimit: number;
  nameError?: string;
  descriptionError?: string;
};

export default function ProjectFields({
  formId,
  busy,
  name,
  description,
  descriptionLimit,
  nameError,
  descriptionError,
}: Props) {
  const localize = useLocalize();
  const nameId = `${formId}-name`;
  const descriptionId = `${formId}-description`;
  return (
    <>
      <div className="grid gap-2">
        <Label htmlFor={nameId} className="text-sm font-normal">
          {localize('com_ui_name')}
        </Label>
        <Input
          {...name}
          id={nameId}
          readOnly={busy}
          maxLength={MAX_CHAT_PROJECT_NAME_LENGTH}
          aria-invalid={Boolean(nameError)}
          aria-describedby={nameError ? `${nameId}-error` : undefined}
          className="w-full min-w-0"
        />
        {nameError && (
          <p id={`${nameId}-error`} role="alert" className="text-text-destructive text-xs">
            {nameError}
          </p>
        )}
      </div>
      <div className="grid gap-2" hidden={descriptionLimit <= 0}>
        <Label htmlFor={descriptionId} className="text-sm font-normal">
          {localize('com_ui_description')}
        </Label>
        <Textarea
          maxLength={descriptionLimit}
          {...description}
          id={descriptionId}
          placeholder={localize('com_ui_optional_placeholder')}
          rows={3}
          readOnly={busy}
          aria-invalid={Boolean(descriptionError)}
          aria-describedby={descriptionError ? `${descriptionId}-error` : undefined}
          variant="transparent"
          className="min-h-[5rem] w-full min-w-0 resize-none"
        />
        {descriptionError && (
          <p id={`${descriptionId}-error`} role="alert" className="text-text-destructive text-xs">
            {descriptionError}
          </p>
        )}
      </div>
    </>
  );
}
