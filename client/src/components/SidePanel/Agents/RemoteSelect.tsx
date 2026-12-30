import { useContext, useEffect, useId, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import { Alert, Button, Dropdown, Spinner, labelVariants } from '@librechat/client';
import type { A2AAgentOption } from 'librechat-data-provider';
import type { RemoteChoice } from './remote';
import type { AgentForm } from '~/common';
import { isRemoteChoice, isRuntimeChanged, listCleared, listRefused } from './remote';
import { AgentEditorContext } from '~/components/Automations/useAgentEditor';
import { useWorkspace } from '~/components/Workspace/presentation';
import { getRetryAfterSeconds } from '~/utils/errors';
import { useA2AAgentQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** No remote agent has this id, since each begins with a letter or a digit. */
const LOCAL = '-';

/** What the picked agent says of itself, or that it does not answer. */
function RemoteSummary({ agent }: { agent: A2AAgentOption }) {
  const localize = useLocalize();
  const page = useWorkspace();
  const { data, isError, isFetching, refetch, error, errorUpdatedAt } = useA2AAgentQuery(agent.id);
  const retryAfter = isError ? getRetryAfterSeconds(error) : undefined;
  const [remaining, setRemaining] = useState(0);

  useEffect(() => {
    if (!isError || retryAfter == null || retryAfter <= 0) {
      setRemaining(0);
      return;
    }
    const deadline = (errorUpdatedAt || Date.now()) + retryAfter * 1000;
    const initial = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    setRemaining(initial);
    if (initial <= 0) {
      return;
    }
    const id = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(left);
      if (left <= 0) {
        window.clearInterval(id);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [agent.id, errorUpdatedAt, isError, retryAfter]);

  if (isFetching) {
    return (
      <p role="status" className="text-text-secondary flex items-center gap-2 text-xs">
        <Spinner className="size-3.5" aria-hidden="true" />
        {localize('com_agents_remote_checking', { 0: agent.label })}
      </p>
    );
  }
  if (isError || !data) {
    const waiting = remaining > 0;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* A narrow card has no room for both, and puts the button below. */}
        <p
          role="alert"
          className={cn('text-status-error min-w-0 text-xs', page ? 'flex-[1_1_14rem]' : 'flex-1')}
        >
          {localize('com_agents_remote_failed', { 0: agent.label })}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={waiting}
          onClick={() => void refetch()}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
          <span className={waiting ? 'tabular-nums' : undefined}>
            {waiting
              ? localize('com_agents_remote_retry_in', { seconds: remaining })
              : localize('com_ui_retry')}
          </span>
        </Button>
      </div>
    );
  }
  return (
    <div role="status" className="min-w-0 text-xs">
      <p className="text-text-primary font-medium break-words">
        {data.name || agent.label}{' '}
        <span className="text-text-secondary font-normal">({data.host})</span>
      </p>
      {data.description && (
        <p className="text-text-secondary line-clamp-3 break-words">{data.description}</p>
      )}
    </div>
  );
}

/** What a save does to the settings that a remote agent has no use for, before it is saved. */
function RemoteNote({ id, unlisted }: { id: string; unlisted?: string }) {
  const localize = useLocalize();
  const { control, getValues } = useFormContext<AgentForm>();
  const agent = useWatch({ control, name: 'agent' });
  const form = { ...getValues(), agent };
  const changed = isRuntimeChanged(form);
  const names = (changed ? listCleared(form) : listRefused(agent))
    .map((key) => localize(key))
    .join(', ');
  return (
    <div id={id} className="flex flex-col gap-2">
      {unlisted ? (
        <Alert variant="warning">{localize('com_agents_remote_unlisted', { 0: unlisted })}</Alert>
      ) : (
        <p className="text-text-secondary text-xs">{localize('com_agents_remote_note')}</p>
      )}
      {names && (!unlisted || !changed) && (
        <Alert variant="warning" role="status">
          {localize(changed ? 'com_agents_remote_clears' : 'com_agents_remote_refused', {
            0: names,
          })}
        </Alert>
      )}
    </div>
  );
}

/** Whether the agent runs on a model, or on a remote agent that the operator set up. */
export default function RemoteSelect({
  choice,
  captionClassName,
}: {
  choice: RemoteChoice;
  captionClassName?: string;
}) {
  const { options, picked, unlisted } = choice;
  const localize = useLocalize();
  const captionId = useId();
  const noteId = useId();
  const { setValue } = useFormContext<AgentForm>();
  const editor = useContext(AgentEditorContext);
  const remote = isRemoteChoice(choice);
  const current = picked?.id ?? unlisted ?? LOCAL;

  const items = [
    { value: LOCAL, label: localize('com_agents_runs_on_model') },
    ...options.map(({ id, label }) => ({ value: id, label })),
  ];
  if (unlisted) {
    items.push({ value: unlisted, label: localize('com_agents_remote_missing', { 0: unlisted }) });
  }

  return (
    <>
      {/* The dropdown takes no id that a `label` could point to, so this names it instead. */}
      <span
        id={captionId}
        className={cn(
          'block w-full wrap-anywhere',
          labelVariants({ variant: 'field' }),
          captionClassName,
        )}
      >
        {localize('com_agents_runs_on')}
      </span>
      <div className="flex min-w-0 flex-col gap-2">
        <Dropdown
          variant="field"
          sameWidth
          value={current}
          options={items}
          testId="agent-runs-on"
          aria-labelledby={captionId}
          aria-describedby={remote ? noteId : undefined}
          onChange={(id) => {
            if (id === current) return;
            const change = () =>
              setValue('sdk_runtime', id === LOCAL ? null : { id, protocolVersion: 1 }, {
                shouldDirty: true,
              });
            if (editor) editor.beforeChange(change);
            else change();
          }}
        />
        {picked && <RemoteSummary agent={picked} />}
        {remote && <RemoteNote id={noteId} unlisted={unlisted} />}
      </div>
    </>
  );
}
