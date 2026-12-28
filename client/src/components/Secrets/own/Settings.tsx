import { useRef, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import {
  Button,
  EmptyState,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogTrigger,
  Skeleton,
  useToastContext,
} from '@librechat/client';
import type { OwnAgentSecret } from 'librechat-data-provider';
import { useDeleteOwnAgentSecret, useOwnAgentSecretsQuery } from '~/data-provider';
import useLoadFailure from '~/hooks/useLoadFailure';
import Row from '~/components/Nav/Settings/Row';
import { LoadError } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { useDate } from '../text';
import { Name } from '../parts';
import Remove from '../Remove';
import Dialog from './Dialog';

type Asked = { kind: 'save' | 'remove'; secret: OwnAgentSecret };

function List({ onEmptied }: { onEmptied: () => void }) {
  const localize = useLocalize();
  const date = useDate();
  const { showToast } = useToastContext();
  const query = useOwnAgentSecretsQuery();
  const failure = useLoadFailure(query);
  const remove = useDeleteOwnAgentSecret();
  const openerRef = useRef<HTMLElement | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const ask = (next: Asked, from: HTMLElement) => {
    openerRef.current = from;
    setAsked(next);
  };
  if (query.data == null) {
    return failure != null ? (
      <LoadError title={localize('com_ui_own_secrets_load_error')} failure={failure} />
    ) : (
      <div className="flex flex-col gap-2" role="status">
        <span className="sr-only">{localize('com_ui_loading')}</span>
        <Skeleton className="h-14 rounded-xl" />
      </div>
    );
  }
  const { secrets } = query.data;
  const detailOf = ({ agentName, setAt, newHosts }: OwnAgentSecret) =>
    [
      agentName ?? localize('com_ui_own_secret_agent_gone'),
      setAt
        ? localize('com_ui_secret_saved_on', { 0: date(setAt) })
        : localize('com_ui_own_secret_not_added'),
      newHosts != null && localize('com_ui_own_secret_new_hosts', { 0: newHosts.join(', ') }),
    ]
      .filter(Boolean)
      .join(' · ');
  return (
    <>
      {secrets.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title={localize('com_ui_own_secrets_empty')}
          description={localize('com_ui_own_secrets_empty_info')}
        />
      ) : (
        <ul className="border-border-light divide-border-light max-h-[60dvh] divide-y overflow-y-auto rounded-xl border">
          {secrets.map((secret) => (
            <li key={`${secret.agentId}:${secret.name}`} className="flex items-center gap-3 p-3">
              <span className="min-w-0 flex-1">
                <Name>{secret.name}</Name>
                <span className="text-text-secondary block text-xs wrap-anywhere">
                  {detailOf(secret)}
                </span>
              </span>
              <span className="flex shrink-0 items-center">
                {(secret.hosts.length > 0 || secret.newHosts != null) && (
                  <Button
                    variant={secret.setAt ? 'quiet' : 'outline'}
                    size="xs"
                    aria-label={localize(
                      secret.setAt ? 'com_ui_secret_replace_name' : 'com_ui_secret_add_value_name',
                      { 0: secret.name },
                    )}
                    onClick={(event) => ask({ kind: 'save', secret }, event.currentTarget)}
                  >
                    {localize(secret.setAt ? 'com_ui_secret_replace' : 'com_ui_secret_add_value')}
                  </Button>
                )}
                {secret.setAt && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={localize('com_ui_secret_remove_name', { 0: secret.name })}
                    onClick={(event) => ask({ kind: 'remove', secret }, event.currentTarget)}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {asked?.kind === 'save' && (
        <Dialog secret={asked.secret} triggerRef={openerRef} onClose={() => setAsked(null)} />
      )}
      {asked?.kind === 'remove' && (
        <Remove
          title={localize('com_ui_own_secret_remove_title')}
          text={localize('com_ui_own_secret_remove_text', { 0: asked.secret.name })}
          loading={remove.isLoading}
          triggerRef={openerRef}
          onClose={() => setAsked(null)}
          onRemove={() =>
            remove.mutate(
              { agentId: asked.secret.agentId, name: asked.secret.name },
              {
                onSuccess: () => {
                  setAsked(null);
                  onEmptied();
                },
                onError: () =>
                  showToast({ message: localize('com_ui_secret_error_remove'), status: 'error' }),
              },
            )
          }
        />
      )}
    </>
  );
}

/** In Settings: the values this person saved for the secrets of agents. */
export default function Settings() {
  const localize = useLocalize();
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <Row id="own-secrets-label" label={localize('com_ui_own_secrets')}>
      <OGDialog>
        <OGDialogTrigger asChild>
          <Button variant="outline" aria-labelledby="own-secrets-label">
            {localize('com_ui_manage')}
          </Button>
        </OGDialogTrigger>
        <OGDialogContent ref={contentRef} className="w-11/12 max-w-2xl grid-cols-1">
          <OGDialogHeader className="space-y-0 pe-10 text-start">
            <OGDialogTitle>{localize('com_ui_own_secrets')}</OGDialogTitle>
            <OGDialogDescription className="m-0">
              {localize('com_ui_own_secrets_info')}
            </OGDialogDescription>
          </OGDialogHeader>
          <List onEmptied={() => contentRef.current?.focus()} />
        </OGDialogContent>
      </OGDialog>
    </Row>
  );
}
