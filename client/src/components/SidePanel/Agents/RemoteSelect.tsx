import { useId } from 'react';
import { RefreshCw } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import { Alert, Button, Dropdown, Spinner, labelVariants } from '@librechat/client';
import type { A2AAgentOption } from 'librechat-data-provider';
import type { RemoteChoice } from './remote';
import type { AgentForm } from '~/common';
import { isRemoteChoice, isRuntimeChanged, listCleared, listRefused } from './remote';
import { useA2AAgentQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** No remote agent has this id, since each begins with a letter or a digit. */
const LOCAL = '-';

/** What the picked agent says of itself, or that it does not answer. */
function RemoteSummary({ agent }: { agent: A2AAgentOption }) {
  const localize = useLocalize();
  const { data, isError, isFetching, refetch } = useA2AAgentQuery(agent.id);
  if (isFetching) {
    return (
      <p role="status" className="text-text-secondary flex items-center gap-2 text-xs">
        <Spinner className="size-3.5" aria-hidden="true" />
        {localize('com_agents_remote_checking', { 0: agent.label })}
      </p>
    );
  }
  if (isError || !data) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-status-error min-w-0 flex-1 text-xs">
          {localize('com_agents_remote_failed', { 0: agent.label })}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
          <RefreshCw className="size-4" aria-hidden="true" />
          {localize('com_ui_retry')}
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
  const remote = isRemoteChoice(choice);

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
          labelVariants(),
          'font-medium',
          captionClassName,
        )}
      >
        {localize('com_agents_runs_on')}
      </span>
      <div className="flex min-w-0 flex-col gap-2">
        <Dropdown
          variant="field"
          sameWidth
          value={picked?.id ?? unlisted ?? LOCAL}
          options={items}
          testId="agent-runs-on"
          aria-labelledby={captionId}
          aria-describedby={remote ? noteId : undefined}
          onChange={(id) =>
            setValue('sdk_runtime', id === LOCAL ? null : { id, protocolVersion: 1 }, {
              shouldDirty: true,
            })
          }
        />
        {picked && <RemoteSummary agent={picked} />}
        {remote && <RemoteNote id={noteId} unlisted={unlisted} />}
      </div>
    </>
  );
}
