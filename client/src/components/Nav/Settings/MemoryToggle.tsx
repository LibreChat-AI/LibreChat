import { useState, useEffect } from 'react';
import { Switch, Spinner, useToastContext } from '@librechat/client';
import { useGetUserQuery, useUpdateMemoryPreferencesMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Row from './Row';

export default function MemoryToggle() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { data: user } = useGetUserQuery();
  const [referenceSavedMemories, setReferenceSavedMemories] = useState(true);

  const mutation = useUpdateMemoryPreferencesMutation({
    onSuccess: () =>
      showToast({ message: localize('com_ui_preferences_updated'), status: 'success' }),
    onError: () => {
      showToast({ message: localize('com_ui_error_updating_preferences'), status: 'error' });
      setReferenceSavedMemories((prev) => !prev);
    },
  });

  useEffect(() => {
    if (user?.personalization?.memories !== undefined) {
      setReferenceSavedMemories(user.personalization.memories);
    }
  }, [user?.personalization?.memories]);

  const onToggle = (checked: boolean) => {
    setReferenceSavedMemories(checked);
    mutation.mutate({ memories: checked });
  };

  return (
    <Row
      id="reference-saved-memories-label"
      badge={
        <span className="size-4 shrink-0">
          {mutation.isLoading && <Spinner className="size-4" />}
        </span>
      }
      label={localize('com_ui_reference_saved_memories')}
      info={localize('com_ui_reference_saved_memories_description')}
    >
      <span id="reference-saved-memories-description" className="sr-only">
        {localize('com_ui_reference_saved_memories_description')}
      </span>
      <Switch
        checked={referenceSavedMemories}
        onCheckedChange={onToggle}
        disabled={mutation.isLoading}
        aria-labelledby="reference-saved-memories-label"
        aria-describedby="reference-saved-memories-description"
      />
    </Row>
  );
}
