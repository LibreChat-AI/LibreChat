import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { dataService, displayNameSchema, MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  Button,
  Input,
  Label,
  Spinner,
  OGDialog,
  OGDialogTrigger,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { TUser } from 'librechat-data-provider';
import { useGetUserQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Row from './Row';

export default function DisplayName() {
  const localize = useLocalize();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const { data: user } = useGetUserQuery();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const parsed = displayNameSchema.safeParse(draft);
  const invalid = !parsed.success && draft !== (user?.name ?? '');
  const mutation = useMutation([MutationKeys.updateDisplayName], dataService.updateDisplayName, {
    onSuccess: async ({ name }) => {
      await client.cancelQueries([QueryKeys.user]);
      client.setQueryData<TUser>([QueryKeys.user], (current) => current && { ...current, name });
      setOpen(false);
      showToast({ message: localize('com_ui_preferences_updated'), status: 'success' });
      void client.invalidateQueries([QueryKeys.user]);
    },
    onError: () =>
      showToast({ message: localize('com_ui_error_updating_preferences'), status: 'error' }),
  });
  const canSave = !!user && parsed.success && parsed.data !== user.name && !mutation.isLoading;

  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        if (mutation.isLoading) {
          return;
        }
        if (next) {
          setDraft(user?.name ?? '');
        }
        setOpen(next);
      }}
    >
      <Row label={localize('com_ui_display_name')} description={user?.name}>
        <OGDialogTrigger asChild>
          <Button
            variant="outline"
            aria-label={localize('com_ui_edit_display_name')}
            disabled={!user}
          >
            {localize('com_ui_edit')}
          </Button>
        </OGDialogTrigger>
      </Row>
      <OGDialogTemplate
        title={localize('com_ui_edit_display_name')}
        className="max-w-md"
        cancelDisabled={mutation.isLoading}
        main={
          <form
            id="account-display-name-form"
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSave) {
                mutation.mutate(parsed.data);
              }
            }}
          >
            <Label htmlFor="account-display-name">{localize('com_ui_display_name')}</Label>
            <Input
              id="account-display-name"
              autoComplete="name"
              value={draft}
              disabled={mutation.isLoading}
              onChange={(event) => setDraft(event.target.value)}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'account-display-name-error' : undefined}
            />
            {invalid && (
              <p
                id="account-display-name-error"
                className="text-text-destructive text-sm"
                role="alert"
              >
                {localize('com_ui_display_name_invalid')}
              </p>
            )}
          </form>
        }
        selection={
          <Button
            aria-busy={mutation.isLoading}
            type="submit"
            form="account-display-name-form"
            variant="submit"
            disabled={!canSave}
          >
            <span className="inline-grid place-items-center">
              <span className={mutation.isLoading ? 'opacity-0' : undefined}>
                {localize('com_ui_save')}
              </span>
              {mutation.isLoading && <Spinner className="absolute size-4" aria-hidden="true" />}
            </span>
          </Button>
        }
      />
    </OGDialog>
  );
}
