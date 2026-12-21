import { Input } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { RowHead } from '~/components/Workspace/Page/Section';
import { validateEmail } from '~/utils';
import { useLocalize } from '~/hooks';

const fieldClass = 'h-9';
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
  const workspace = useWorkspace();
  const {
    control,
    formState: { errors },
  } = useFormContext<AgentForm>();

  const fields = (
    <div className={workspace ? 'grid gap-2 sm:grid-cols-2' : 'space-y-2'}>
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
              className={!workspace ? fieldClass : undefined}
              id="support-contact-name"
              type="text"
              placeholder={localize('com_ui_support_contact_name_placeholder')}
              aria-label={localize('com_ui_support_contact_name')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-name-error' : undefined}
            />
            {!workspace && error && (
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
              className={!workspace ? fieldClass : undefined}
              id="support-contact-email"
              type="email"
              placeholder={localize('com_ui_support_contact_email_placeholder')}
              aria-label={localize('com_ui_support_contact_email')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-email-error' : undefined}
            />
            {!workspace && error && (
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

  if (workspace) {
    return (
      <div role="group" aria-labelledby="support-contact-heading" className="pb-2">
        <RowHead id="support-contact-heading" label={localize('com_ui_support_contact')}>
          {/* Both fields' messages share the heading line, so the inputs never move. */}
          {(errors.support_contact?.name ?? errors.support_contact?.email) != null && (
            <span role="alert" className="text-status-error truncate text-xs">
              <span id="support-contact-name-error">{errors.support_contact?.name?.message}</span>
              {errors.support_contact?.name != null && errors.support_contact?.email != null
                ? ' · '
                : null}
              <span id="support-contact-email-error">{errors.support_contact?.email?.message}</span>
            </span>
          )}
        </RowHead>
        {fields}
      </div>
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
