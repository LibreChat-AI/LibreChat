import { useState, useEffect } from 'react';
import { Switch, InfoHoverCard, ESide, useToastContext } from '@librechat/client';
import { useGetUserQuery, useUpdateMemoryPreferencesMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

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
    <div className="flex items-center justify-between">
      <div className="flex items-center space-x-2">
        <div id="reference-saved-memories-label">{localize('com_ui_reference_saved_memories')}</div>
        <span id="reference-saved-memories-description" className="sr-only">
          {localize('com_ui_reference_saved_memories_description')}
        </span>
        <InfoHoverCard
          side={ESide.Bottom}
          text={localize('com_ui_reference_saved_memories_description')}
        />
      </div>
      <Switch
        checked={referenceSavedMemories}
        onCheckedChange={onToggle}
        disabled={mutation.isLoading}
        className="ms-4"
        aria-labelledby="reference-saved-memories-label"
        aria-describedby="reference-saved-memories-description"
      />
    </div>
  );
}
