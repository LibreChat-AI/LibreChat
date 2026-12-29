import { Input } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { validateEmail } from '~/utils';
import { useLocalize } from '~/hooks';

export const SUPPORT_CONTACT_NAME_MIN_LENGTH = 3;

export function getSupportContactErrors(
  contact: AgentForm['support_contact'],
  localize: ReturnType<typeof useLocalize>,
): { name?: string; email?: string } {
  const errors: { name?: string; email?: string } = {};
  const name = contact?.name ?? '';
  if (name.length > 0 && name.length < SUPPORT_CONTACT_NAME_MIN_LENGTH) {
    errors.name = localize('com_ui_support_contact_name_min_length', {
      minLength: SUPPORT_CONTACT_NAME_MIN_LENGTH,
    });
  }
  const emailResult = validateEmail(
    contact?.email ?? '',
    localize('com_ui_support_contact_email_invalid'),
  );
  if (emailResult !== true) {
    errors.email = emailResult;
  }
  return errors;
}

export default function SupportContact() {
  const localize = useLocalize();
  const page = useWorkspace();
  const { control } = useFormContext<AgentForm>();

  const fields = (
    <div className={page ? 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2' : 'space-y-2'}>
      {page && (
        <label className="text-sm" htmlFor="support-contact-name">
          {localize('com_ui_support_contact_name')}
        </label>
      )}
      <Controller
        name="support_contact.name"
        control={control}
        rules={{
          minLength: {
            value: SUPPORT_CONTACT_NAME_MIN_LENGTH,
            message: localize('com_ui_support_contact_name_min_length', {
              minLength: SUPPORT_CONTACT_NAME_MIN_LENGTH,
            }),
          },
        }}
        render={({ field, fieldState: { error } }) => (
          <div className="flex flex-col">
            <Input
              {...field}
              value={field.value ?? ''}
              className={page ? undefined : 'h-9'}
              id="support-contact-name"
              type="text"
              placeholder={localize('com_ui_support_contact_name_placeholder')}
              aria-label={localize('com_ui_support_contact_name')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-name-error' : undefined}
            />
            {error && (
              <span
                id="support-contact-name-error"
                className="text-text-destructive mt-1 text-xs"
                role="alert"
                aria-live="polite"
              >
                {error.message}
              </span>
            )}
          </div>
        )}
      />
      {page && (
        <label className="text-sm" htmlFor="support-contact-email">
          {localize('com_ui_support_contact_email')}
        </label>
      )}
      <Controller
        name="support_contact.email"
        control={control}
        rules={{
          validate: (value) =>
            validateEmail(value ?? '', localize('com_ui_support_contact_email_invalid')),
        }}
        render={({ field, fieldState: { error } }) => (
          <div className="flex flex-col">
            <Input
              {...field}
              value={field.value ?? ''}
              className={page ? undefined : 'h-9'}
              id="support-contact-email"
              type="email"
              placeholder={localize('com_ui_support_contact_email_placeholder')}
              aria-label={localize('com_ui_support_contact_email')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-email-error' : undefined}
            />
            {error && (
              <span
                id="support-contact-email-error"
                className="text-text-destructive mt-1 text-xs"
                role="alert"
                aria-live="polite"
              >
                {error.message}
              </span>
            )}
          </div>
        )}
      />
    </div>
  );

  if (page) {
    return (
      <section className="flex flex-col gap-2" aria-label={localize('com_ui_support_contact')}>
        <h3 className="text-text-primary text-sm font-medium">
          {localize('com_ui_support_contact')}
        </h3>
        {fields}
      </section>
    );
  }

  return (
    <fieldset className="flex min-w-0 flex-col border-0 p-0">
      <legend className="text-text-primary text-1xs mb-1.5 block w-full p-0 font-medium">
        {localize('com_ui_support_contact')}
      </legend>
      {fields}
    </fieldset>
  );
}
