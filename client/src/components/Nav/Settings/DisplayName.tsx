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
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <span>{localize('com_ui_display_name')}</span>
          <p className="text-text-secondary truncate text-xs">{user?.name}</p>
        </div>
        <OGDialogTrigger asChild>
          <Button
            variant="outline"
            aria-label={localize('com_ui_edit_display_name')}
            disabled={!user}
          >
            {localize('com_ui_edit')}
          </Button>
        </OGDialogTrigger>
      </div>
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
            type="submit"
            form="account-display-name-form"
            variant="submit"
            disabled={!canSave}
          >
            {mutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
            {localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
}
