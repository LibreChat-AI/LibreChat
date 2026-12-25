import { useId } from 'react';
import { Label, Switch } from '@librechat/client';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TArtifact } from 'librechat-data-provider';
import useLocalize from '~/hooks/useLocalize';

/**
 * Whether notes on the artifact show who wrote them, inside its share dialog. Applies at once, apart
 * from the dialog's Save.
 */
export default function Names({
  artifactId,
  isNamed,
}: {
  artifactId: string;
  /** As it is on the artifact, for as long as nobody has changed it here. */
  isNamed: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const change = useMutation<TArtifact, unknown, boolean>(
    (next) => dataService.nameArtifactNotes(artifactId, next),
    {
      onSuccess: (artifact) => {
        client.setQueryData<TArtifact | null>([QueryKeys.artifact, artifactId], artifact);
        void client.invalidateQueries([QueryKeys.artifacts]);
        /** The list that is loaded has names, or lacks them. */
        void client.invalidateQueries([QueryKeys.artifactNotes, artifactId]);
      },
    },
  );
  /** The library takes a moment to load its list again. */
  const known = change.data ? !change.data.hidesNames : isNamed;
  const isOn = change.isLoading ? change.variables : known;
  return (
    <div className="px-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor={id} variant="row" className="cursor-pointer">
            {localize('com_ui_exhibit_names')}
          </Label>
          <p id={`${id}-about`} className="text-text-secondary text-xs">
            {localize(isOn ? 'com_ui_exhibit_names_on' : 'com_ui_exhibit_names_off')}
          </p>
        </div>
        <Switch
          id={id}
          checked={isOn}
          disabled={change.isLoading}
          onCheckedChange={(next) => change.mutate(next)}
          aria-label={localize('com_ui_exhibit_names')}
          aria-describedby={`${id}-about`}
        />
      </div>
      {change.isError && (
        <p role="alert" className="text-text-primary mt-1 text-sm">
          {localize('com_ui_exhibit_edit_error')}
        </p>
      )}
    </div>
  );
}
