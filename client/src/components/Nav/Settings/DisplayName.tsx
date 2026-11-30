import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Label, useToastContext } from '@librechat/client';
import { dataService, displayNameSchema, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { TUser } from 'librechat-data-provider';
import { useGetUserQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function DisplayName() {
  const localize = useLocalize();
  const client = useQueryClient();
  const { showToast } = useToastContext();
  const { data: user } = useGetUserQuery();
  const [draft, setDraft] = useState<string>();
  const value = draft ?? user?.name ?? '';
  const invalid = draft !== undefined && !displayNameSchema.safeParse(value).success;
  const mutation = useMutation([MutationKeys.updateDisplayName], dataService.updateDisplayName, {
    onSuccess: async ({ name }) => {
      await client.cancelQueries([QueryKeys.user]);
      client.setQueryData<TUser>([QueryKeys.user], (current) => current && { ...current, name });
      setDraft(undefined);
      showToast({ message: localize('com_ui_preferences_updated'), status: 'success' });
      void client.invalidateQueries([QueryKeys.user]);
    },
    onError: () =>
      showToast({ message: localize('com_ui_error_updating_preferences'), status: 'error' }),
  });

  const canSave =
    !!user && draft !== undefined && !invalid && value.trim() !== user.name && !mutation.isLoading;

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) {
          mutation.mutate(value);
        }
      }}
    >
      <Label htmlFor="account-display-name">{localize('com_ui_display_name')}</Label>
      <div className="flex items-center gap-2">
        <Input
          id="account-display-name"
          autoComplete="name"
          value={value}
          disabled={!user || mutation.isLoading}
          onChange={(event) => setDraft(event.target.value)}
          aria-invalid={invalid}
          aria-describedby={invalid ? 'account-display-name-error' : undefined}
        />
        <Button type="submit" variant="submit" disabled={!canSave}>
          {localize('com_ui_save')}
        </Button>
      </div>
      {invalid && (
        <p id="account-display-name-error" className="text-text-destructive text-sm" role="alert">
          {localize('com_ui_display_name_invalid')}
        </p>
      )}
    </form>
  );
}
