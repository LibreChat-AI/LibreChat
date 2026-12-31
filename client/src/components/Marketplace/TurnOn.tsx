import { useId } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { Switch, Label, ErrorCard, InfoHoverCard } from '@librechat/client';
import { useAnyFetching, useGetSkillStatesQuery, useGetStartupConfig } from '~/data-provider';
import { joinFailures, retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import useSkillActiveState from '~/hooks/Skills/useSkillActiveState';
import { useAuthContext, useLocalize } from '~/hooks';

/** The explicit last step of a skill install: off until the user chooses to turn it on. */
export default function TurnOn({ skillId }: { skillId: string }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const id = useId();
  const { isActive, toggle, isLoading } = useSkillActiveState();
  const statesQuery = useGetSkillStatesQuery();
  const configQuery = useGetStartupConfig();
  const failure = joinFailures(
    useQueryFailure(statesQuery, skillId),
    useQueryFailure(configQuery, skillId),
  );
  const target = { _id: skillId, author: user?.id ?? '', source: 'marketplace' } as Parameters<
    typeof toggle
  >[0];
  const active = isActive(target);
  /* A settled install invalidates the states map; a click before the refetch lands would write from the stale map. */
  const syncing = useAnyFetching({ queryKey: [QueryKeys.skillStates] });

  return (
    <div className="flex flex-col gap-2">
      {failure && (
        <ErrorCard
          message={localize('com_marketplace_error_skill_state')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Label id={id} className="w-fit">
            {localize('com_marketplace_use_in_chat')}
          </Label>
          <InfoHoverCard icon="info" text={localize('com_marketplace_turn_on_hint')} />
        </div>
        <Switch
          aria-labelledby={id}
          checked={active}
          disabled={isLoading || failure != null || syncing}
          onCheckedChange={() => toggle(target)}
        />
      </div>
    </div>
  );
}
