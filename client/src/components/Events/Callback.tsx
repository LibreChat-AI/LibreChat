import { useEffect, useId, useMemo, useState } from 'react';
import { Alert, Button, Input, Label, Spinner } from '@librechat/client';
import type { EventSetupAccess } from 'librechat-data-provider';
import type { Pending } from './pending';
import { clear, isInstallation, leave, providerLabels, returnPath } from './pending';
import { useEventBind, useEventSetupMutations } from '~/data-provider/Events';
import { canRetry, setupErrorText } from './errors';
import { useLocalize } from '~/hooks';

/**
 * Finishes a connection a provider sent back: posts the callback once, and says what came of
 * it. The callback is dropped from the tab as soon as it can no longer be used.
 */
export default function Callback({
  pending,
  access,
  go = (url: string) => window.location.assign(url),
}: {
  pending: Pending;
  access: EventSetupAccess;
  go?: (url: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const { install } = useEventSetupMutations();
  const [typed, setTyped] = useState('');
  // An authorization made for an install that already existed names no installation.
  const [installation, setInstallation] = useState(pending.installation);
  const [blocked, setBlocked] = useState(false);
  const back = returnPath();
  const { code, state, provider } = pending;
  const title = localize(providerLabels[provider]);
  const usable = access.manage && !pending.cancelled && code != null;
  /** GitHub names the installation, or the admin does; Linear's code names the workspace. */
  const named = provider !== 'github' || installation != null;
  const payload = useMemo(() => {
    if (!usable || !named) {
      return undefined;
    }
    return provider === 'github' ? { installation, state, code } : { provider, state, code };
  }, [usable, named, provider, installation, state, code]);
  const bind = useEventBind(payload, pending.savedAt);
  const spent = !usable || bind.isSuccess || (bind.isError && !canRetry(bind.error));

  useEffect(() => {
    if (spent) {
      clear();
    }
  }, [spent]);

  const again = () => {
    setBlocked(false);
    install.mutate(provider, { onSuccess: (links) => setBlocked(!leave(links.url, go)) });
  };
  const restart = (
    <Button type="button" variant="outline" disabled={install.isLoading} onClick={again}>
      {localize('com_ui_events_connect_again')}
    </Button>
  );
  const stuck = (install.isError || blocked) && (
    <Alert variant="error">{setupErrorText(localize, install.error, title)}</Alert>
  );

  if (!access.manage) {
    return <Alert variant="error">{localize('com_ui_events_connect_error_forbidden')}</Alert>;
  }
  if (pending.cancelled) {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="warning">{localize('com_ui_events_connect_cancelled', { 0: title })}</Alert>
        {restart}
        {stuck}
      </div>
    );
  }
  if (bind.isSuccess) {
    const active = bind.data.status === 'active';
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant={active ? 'success' : 'warning'}>
          {active
            ? localize('com_ui_events_connect_done', { 0: bind.data.account.name })
            : localize('com_ui_events_connect_done_suspended', {
                0: bind.data.account.name,
                1: title,
              })}
        </Alert>
        {back != null && (
          <a className="text-text-primary text-sm underline" href={back}>
            {localize('com_ui_events_connect_back')}
          </a>
        )}
      </div>
    );
  }
  if (bind.isError && !bind.isFetching) {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="error">{setupErrorText(localize, bind.error, title)}</Alert>
        <div className="flex flex-wrap gap-2">
          {canRetry(bind.error) && (
            <Button type="button" onClick={() => void bind.refetch()}>
              {localize('com_ui_retry')}
            </Button>
          )}
          {restart}
        </div>
        {stuck}
      </div>
    );
  }
  if (payload != null) {
    return (
      <p role="status" className="text-text-secondary flex items-center gap-2 text-sm">
        <Spinner className="size-4" />
        <span>{localize('com_ui_events_connect_binding')}</span>
      </p>
    );
  }
  const valid = isInstallation(typed);
  return (
    <form
      className="flex flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        // Never a submit of a form this is drawn inside.
        event.stopPropagation();
        if (valid) {
          setInstallation(typed);
        }
      }}
    >
      <Label htmlFor={`${id}-installation`}>{localize('com_ui_events_connect_installation')}</Label>
      <Input
        id={`${id}-installation`}
        inputMode="numeric"
        autoComplete="off"
        value={typed}
        aria-invalid={typed !== '' && !valid}
        aria-describedby={`${id}-hint`}
        onChange={(event) => setTyped(event.target.value.trim())}
      />
      <p id={`${id}-hint`} className="text-text-secondary text-xs">
        {localize('com_ui_events_connect_installation_hint')}
      </p>
      <Button type="submit" disabled={!valid}>
        {localize('com_ui_events_connect_submit')}
      </Button>
    </form>
  );
}
