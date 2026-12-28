import { useEffect, useRef, useState } from 'react';
import { KeyRound, Plus } from 'lucide-react';
import { Button, EmptyState, Skeleton, useToastContext } from '@librechat/client';
import type { AgentSecret } from 'librechat-data-provider';
import { useSaveAgentSecret, useAgentSecretsQuery, useDeleteAgentSecret } from '~/data-provider';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize } from '~/hooks';
import { LoadError } from '~/components/ui';
import { REFUSAL_TEXT } from './text';
import { HEADING_ID } from './shown';
import Audience from './Audience';
import Editor from './Editor';
import Remove from './Remove';
import Card from './Card';

type Asked =
  | { kind: 'edit'; secret?: AgentSecret; coding?: boolean }
  | { kind: 'remove'; secret: AgentSecret };

/**
 * The secrets of an agent: a list, where each opens to who may use it. Where the operator turned
 * secrets off, the saved ones can only be removed.
 */
export default function Page({ agentId, isOff = false }: { agentId: string; isOff?: boolean }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const query = useAgentSecretsQuery(agentId);
  const failure = useLoadFailure(query);
  const stale = useStaleFailure(query);
  const save = useSaveAgentSecret();
  const remove = useDeleteAgentSecret();
  const [asked, setAsked] = useState<Asked | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => headingRef.current?.focus(), []);

  const ask = (next: Asked, from: HTMLElement) => {
    openerRef.current = from;
    setAsked(next);
  };
  const setCoding = (secret: AgentSecret, coding: boolean, from: HTMLElement) => {
    if (coding && secret.setBy?.id !== user?.id) {
      ask({ kind: 'edit', secret, coding }, from);
      return;
    }
    const { name, hosts, note } = secret;
    save.mutate(
      { agentId, name, hosts, uses: { coding }, ...(note && { note }) },
      {
        onError: ({ code }) =>
          code === 'value_needed'
            ? ask({ kind: 'edit', secret, coding }, from)
            : showToast({ message: localize(REFUSAL_TEXT[code]), status: 'error' }),
      },
    );
  };
  const confirmRemoval = (name: string) =>
    remove.mutate(
      { agentId, name },
      {
        onSuccess: () => {
          /** The button that asked goes with its row. */
          openerRef.current = headingRef.current;
          setAsked(null);
        },
        onError: () =>
          showToast({ message: localize('com_ui_secret_error_remove'), status: 'error' }),
      },
    );

  const { data } = query;
  const isFull = data != null && data.secrets.length >= data.limits.maxPerAgent;
  return (
    <div className="mx-auto w-full max-w-3xl py-2">
      <header className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h1
            id={HEADING_ID}
            ref={headingRef}
            tabIndex={-1}
            className="text-xl font-semibold outline-hidden"
          >
            {localize('com_ui_secrets')}
          </h1>
          <p className="text-text-secondary mt-1 text-sm">
            {localize(isOff ? 'com_ui_secrets_off' : 'com_ui_secrets_info')}
          </p>
          {!isOff && isFull && (
            <p className="text-text-secondary mt-1 text-xs">
              {localize('com_ui_secrets_full', { 0: data.limits.maxPerAgent })}
            </p>
          )}
        </div>
        {!isOff && (
          <Button
            variant="submit"
            size="sm"
            disabled={data == null || isFull}
            onClick={(event) => ask({ kind: 'edit' }, event.currentTarget)}
          >
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_secret_add')}
          </Button>
        )}
      </header>
      {data == null && failure == null && (
        <div className="flex flex-col gap-2.5" role="status">
          <span className="sr-only">{localize('com_ui_loading')}</span>
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
        </div>
      )}
      {data == null && failure != null && (
        <LoadError title={localize('com_ui_secrets_load_error')} failure={failure} />
      )}
      {data != null && stale != null && (
        <LoadError beside title={localize('com_ui_secrets_load_error')} failure={stale} />
      )}
      {data?.secrets.length === 0 && (
        <div className="border-border-light flex min-h-56 rounded-xl border">
          <EmptyState
            icon={KeyRound}
            title={localize('com_ui_secrets_empty')}
            description={isOff ? undefined : localize('com_ui_secrets_empty_info')}
          />
        </div>
      )}
      {data != null && data.secrets.length > 0 && (
        <>
          <ul className="flex flex-col gap-2.5">
            {data.secrets.map((secret) => (
              <Card
                key={secret.name}
                secret={secret}
                isOff={isOff}
                saving={
                  save.isLoading && save.variables?.name === secret.name
                    ? save.variables.uses.coding
                    : undefined
                }
                onCoding={(on, from) => setCoding(secret, on, from)}
                onEdit={(from) => ask({ kind: 'edit', secret }, from)}
                onRemove={(from) => ask({ kind: 'remove', secret }, from)}
              />
            ))}
          </ul>
          {!isOff && (
            <div className="mt-4">
              <Audience audience={data.audience} />
            </div>
          )}
        </>
      )}
      {asked?.kind === 'edit' && data != null && (
        <Editor
          agentId={agentId}
          secret={asked.secret}
          coding={asked.coding}
          audience={data.audience}
          maxNoteLength={data.limits.maxNoteLength}
          triggerRef={openerRef}
          onClose={() => setAsked(null)}
        />
      )}
      {asked?.kind === 'remove' && (
        <Remove
          title={localize('com_ui_secret_remove_title')}
          text={localize('com_ui_secret_remove_text', { 0: asked.secret.name })}
          loading={remove.isLoading}
          triggerRef={openerRef}
          onClose={() => setAsked(null)}
          onRemove={() => confirmRemoval(asked.secret.name)}
        />
      )}
    </div>
  );
}
