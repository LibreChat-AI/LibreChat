import { useId, useState } from 'react';
import { Webhook, ExternalLink } from 'lucide-react';
import { CONNECTION_NAME_MAX_LENGTH, CONNECTION_TOKEN_MAX_LENGTH } from 'librechat-data-provider';
import {
  EmptyState,
  Alert,
  Input,
  SecretInput,
  Label,
  Button,
  Spinner,
  InfoHoverCard,
} from '@librechat/client';
import type { ConnectionHook, ConnectionHookError } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useEventTokenMutations } from '~/data-provider/Events';
import { setupErrorLabel } from './errors';
import { useLocalize } from '~/hooks';
import { needLabels } from './needs';

const hookErrors: Record<ConnectionHookError, TranslationKeys> = {
  forbidden: 'com_ui_events_hook_error_forbidden',
  missing: 'com_ui_events_hook_error_missing',
  credential: 'com_ui_events_hook_error_credential',
  limited: 'com_ui_events_hook_error_limited',
  unavailable: 'com_ui_events_hook_error_unavailable',
};

/**
 * Adding a GitHub token connection of the caller's own. The token is typed, sent once and
 * cleared from the field and the mutation as soon as the server answers; it is never shown back.
 */
export default function Tokens({
  cancel,
  onAdded,
}: { cancel?: ReactNode; onAdded?: () => void } = {}) {
  const localize = useLocalize();
  const id = useId();
  const { create, forget } = useEventTokenMutations();
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [added, setAdded] = useState<string | null>(null);
  /** The last refusal, kept here: the mutation that held the token is gone once it settles. */
  const [failure, setFailure] = useState<unknown>(null);

  const add = () => {
    setAdded(null);
    setFailure(null);
    const trimmed = name.trim();
    create.mutate(
      { token: token.trim(), ...(trimmed !== '' && { name: trimmed }) },
      {
        onSuccess: (connection) => {
          setToken('');
          setName('');
          setAdded(connection.account.name);
          onAdded?.();
        },
        onError: (error) => setFailure(error),
        // Whatever the answer, the token is not kept in the mutation once it settles.
        onSettled: () => setTimeout(forget, 0),
      },
    );
  };

  return (
    <section
      aria-label={localize('com_ui_events_token_title')}
      className="flex flex-col gap-2"
      data-testid="event-token-connect"
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // A submit carries through the portal to any form around the dialog.
          event.stopPropagation();
          if (token.trim() && !create.isLoading) add();
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={`${id}-token`} variant="field" className="w-auto">
            {localize('com_ui_events_token_field')}
          </Label>
          <Button variant="link" size="bare" asChild>
            <a
              href="https://github.com/settings/personal-access-tokens/new?repository_hooks=write"
              target="_blank"
              rel="noopener noreferrer"
            >
              {localize('com_ui_github_create')}
              <ExternalLink className="size-3" aria-hidden />
            </a>
          </Button>
        </div>
        <SecretInput
          id={`${id}-token`}
          autoComplete="off"
          spellCheck={false}
          value={token}
          maxLength={CONNECTION_TOKEN_MAX_LENGTH}
          disabled={create.isLoading}
          onChange={(event) => setToken(event.target.value)}
        />
        <div className="text-text-secondary flex items-center gap-1 text-xs">
          {localize('com_ui_github_hooks')}
          <InfoHoverCard text={localize('com_ui_events_token_hint')} />
        </div>
        <Label htmlFor={`${id}-name`} variant="field" className="mt-2">
          {localize('com_ui_events_token_name')}
        </Label>

        <Input
          id={`${id}-name`}
          placeholder={localize('com_ui_github_token_name_hint')}
          value={name}
          maxLength={CONNECTION_NAME_MAX_LENGTH}
          className="min-w-0 flex-1"
          disabled={create.isLoading}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          {cancel && <fieldset disabled={create.isLoading}>{cancel}</fieldset>}
          <Button
            variant="submit"
            className="ms-auto"
            type="submit"
            disabled={create.isLoading || token.trim() === ''}
          >
            {create.isLoading && <Spinner className="size-4" aria-hidden />}
            {localize(cancel ? 'com_ui_github_add_token' : 'com_ui_events_token_add')}
          </Button>
        </div>
      </form>
      {failure != null && <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>}
      {added != null && (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_events_token_added', { 0: added })}
        </p>
      )}
    </section>
  );
}

/** A token connection's webhooks, each with where it is and how it stands. */
export function Hooks({ hooks }: { hooks: ConnectionHook[] | undefined }) {
  const localize = useLocalize();
  if (hooks == null) {
    return null;
  }
  if (hooks.length === 0) {
    return <EmptyState icon={Webhook} title={localize('com_ui_events_hooks_none')} />;
  }
  /** How one stands; a refused one says what the token needs where GitHub named it. */
  const health = (hook: ConnectionHook): string => {
    if (hook.status !== 'failed') {
      return localize(
        hook.status === 'active' ? 'com_ui_events_hook_active' : 'com_ui_events_hook_pending',
        { 0: hook.target },
      );
    }
    if (hook.need != null) {
      return localize('com_ui_events_hook_failed_need', {
        0: hook.target,
        1: localize(needLabels[hook.need]),
      });
    }
    return localize('com_ui_events_hook_failed', {
      0: hook.target,
      1: localize(hookErrors[hook.error ?? 'unavailable']),
    });
  };
  return (
    <ul className="text-text-secondary flex flex-col text-xs" data-testid="event-connection-hooks">
      {hooks.map((hook) => (
        <li key={hook.target} className={hook.status === 'failed' ? 'text-text-warning' : ''}>
          {health(hook)}
        </li>
      ))}
    </ul>
  );
}
