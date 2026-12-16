import { Spinner } from '@librechat/client';
import { Check, CircleAlert, LockKeyhole } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export type SaveState = 'saved' | 'unsaved' | 'saving' | 'failed' | 'invalid' | 'view' | 'new';

/** Where the page stands against what is stored, in words and not only color. */
export default function Status({
  state,
  version,
  className,
}: {
  state: SaveState;
  version?: number;
  className?: string;
}) {
  const localize = useLocalize();
  if (state === 'new') {
    return null;
  }
  const failed = state === 'failed' || state === 'invalid';
  return (
    <p
      role="status"
      className={cn(
        'flex min-w-0 items-center gap-2 text-sm whitespace-nowrap',
        failed ? 'text-status-error' : 'text-text-secondary',
        className,
      )}
    >
      {state === 'unsaved' && (
        <span className="bg-status-warning size-2 shrink-0 rounded-full" aria-hidden="true" />
      )}
      {state === 'saved' && (
        <Check className="text-status-success size-4 shrink-0" aria-hidden="true" />
      )}
      {state === 'saving' && <Spinner className="size-4 shrink-0" />}
      {failed && <CircleAlert className="size-4 shrink-0" aria-hidden="true" />}
      {state === 'view' && <LockKeyhole className="size-4 shrink-0" aria-hidden="true" />}
      <span className="truncate">
        {state === 'unsaved' && localize('com_ui_unsaved_changes')}
        {state === 'saving' && localize('com_agents_editor_saving')}
        {state === 'failed' && localize('com_agents_editor_not_saved')}
        {state === 'invalid' && localize('com_agents_editor_fix_fields')}
        {state === 'view' && localize('com_agents_editor_view_only')}
        {state === 'saved' &&
          (version != null && version > 0
            ? localize('com_agents_editor_saved_version', { 0: version })
            : localize('com_agents_editor_saved'))}
      </span>
    </p>
  );
}
