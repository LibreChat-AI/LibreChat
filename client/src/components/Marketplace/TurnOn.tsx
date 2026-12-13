import { useId } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useIsFetching } from '@tanstack/react-query';
import { Alert, Button, Switch, Label, InfoHoverCard } from '@librechat/client';
import useSkillActiveState from '~/hooks/Skills/useSkillActiveState';
import { useAuthContext, useLocalize } from '~/hooks';

/** The explicit last step of a skill install: off until the user chooses to turn it on. */
export default function TurnOn({ skillId }: { skillId: string }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const id = useId();
  const { isActive, toggle, isLoading, isError, refetch } = useSkillActiveState();
  const target = { _id: skillId, author: user?.id ?? '', source: 'marketplace' } as Parameters<
    typeof toggle
  >[0];
  const active = isActive(target);
  /* A settled install invalidates the states map; a click before the refetch lands would write from the stale map. */
  const syncing = useIsFetching({ queryKey: [QueryKeys.skillStates] }) > 0;

  return (
    <div className="flex flex-col gap-2">
      {isError && (
        <Alert variant="error">
          <span>{localize('com_marketplace_error_generic')}</span>
          <Button variant="outline" size="sm" className="ms-3" onClick={() => refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      )}
      <div className="border-border-light flex items-center justify-between gap-3 rounded-lg border p-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Label id={id} className="w-fit">
            {localize('com_marketplace_use_in_chat')}
          </Label>
          <InfoHoverCard icon="info" text={localize('com_marketplace_turn_on_hint')} />
        </div>
        <Switch
          aria-labelledby={id}
          checked={active}
          disabled={isLoading || isError || syncing}
          onCheckedChange={() => toggle(target)}
        />
      </div>
    </div>
  );
}
