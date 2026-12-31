import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Alert, Button, ErrorCard, Input, Label, Spinner } from '@librechat/client';
import type { AdminConnection, EventSetupAccess } from 'librechat-data-provider';
import type { Pending } from './pending';
import { useEventBind, useEventSetupMutations } from '~/data-provider/Events';
import { clear, isInstallation, leave, providerLabels } from './pending';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { canRetry, setupErrorText } from './errors';
import { useLocalize } from '~/hooks';

/**
 * Posts the callback once and reports failures. Drops the callback when it can no longer be used.
 */
export default function Callback({
  pending,
  access,
  onBound,
  go = (url: string) => window.location.assign(url),
}: {
  pending: Pending;
  access: EventSetupAccess;
  onBound: (connection: AdminConnection) => void;
  go?: (url: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const { install } = useEventSetupMutations();
  const [typed, setTyped] = useState('');
  // An authorization made for an install that already existed names no installation.
  const [installation, setInstallation] = useState(pending.installation);
  const [blocked, setBlocked] = useState(false);
  const finished = useRef(false);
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
  const bindFailure = useQueryFailure(bind, `${pending.savedAt}:${provider}:${installation ?? ''}`);
  const spent = !usable || bind.isSuccess || (bind.isError && !canRetry(bind.error));

  useEffect(() => {
    if (spent) {
      clear();
    }
    if (usable && bind.isSuccess && !finished.current) {
      finished.current = true;
      onBound(bind.data);
    }
  }, [spent, usable, bind.isSuccess, bind.data, onBound]);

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
  if (bindFailure != null) {
    const retryable = canRetry(bindFailure.error);
    return (
      <div className="flex flex-col items-start gap-3">
        <ErrorCard
          className="w-full"
          message={setupErrorText(localize, bindFailure.error, title)}
          manualRetryFailed={retryable && bindFailure.manualRetryFailed === true}
          action={retryable ? retryAction(bindFailure, localize('com_ui_retry')) : undefined}
        />
        {restart}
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
      <Label variant="field" htmlFor={`${id}-installation`}>
        {localize('com_ui_events_connect_installation')}
      </Label>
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
