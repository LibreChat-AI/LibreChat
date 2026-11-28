import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button } from '@librechat/client';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { TrashedFile } from 'librechat-data-provider';
import useFileTrash from '~/hooks/Files/useFileTrash';
import { useLocalize } from '~/hooks';
import Confirm from './Table/Confirm';

export default function Trash() {
  const localize = useLocalize();
  const query = useQuery([QueryKeys.trashedFiles], dataService.getTrashedFiles);
  const restore = useFileTrash('restoreFile');
  const purge = useFileTrash('purgeFile');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [target, setTarget] = useState<TrashedFile>();
  const busy = restore.isLoading || purge.isLoading;
  const [clock, setClock] = useState(Date.now);
  const now = Math.max(clock, Date.now());
  const visible = query.data?.filter((file) => Date.parse(file.purgeAfter) > now);
  const next = visible?.reduce(
    (deadline, file) => Math.min(deadline, Date.parse(file.purgeAfter)),
    Infinity,
  );
  useEffect(() => {
    if (next == null || !Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(1, Math.min(next - Date.now(), 2147483647)),
    );
    return () => window.clearTimeout(timer);
  }, [next, clock]);
  if (!visible) {
    if (query.isError)
      return (
        <Alert variant="error">
          {localize('com_files_load_error')}{' '}
          <Button variant="outline" onClick={() => void query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      );
    return <p role="status">{localize('com_ui_loading')}</p>;
  }
  return (
    <section
      id="my-files-trash-list"
      tabIndex={-1}
      aria-label={localize('com_files_trash')}
      className="min-h-0 overflow-y-auto"
    >
      {(restore.isError || purge.isError || Boolean(restore.data?.failed.length)) && (
        <Alert variant="error">{localize('com_files_trash_change_error')}</Alert>
      )}
      {!visible.length && <p role="status">{localize('com_files_trash_empty')}</p>}
      <ul>
        {visible.map((file) => (
          <li
            key={file.file_id}
            className="border-border-light flex flex-wrap items-center gap-2 border-b py-2"
          >
            <div className="min-w-0 grow basis-40">
              <p className="truncate" title={file.filename}>
                {file.filename}
              </p>
              <p className="text-text-secondary text-sm">
                {localize('com_files_purge_date', {
                  date: new Date(file.purgeAfter).toLocaleString(
                    document.documentElement.lang || undefined,
                    { dateStyle: 'medium', timeStyle: 'short' },
                  ),
                })}
              </p>
            </div>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => restore.mutate([file.file_id])}
            >
              {localize('com_files_restore')}
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                setTarget(file);
              }}
            >
              {localize('com_files_purge')}
            </Button>
          </li>
        ))}
      </ul>
      {target && Date.parse(target.purgeAfter) > now && (
        <Confirm
          permanent
          files={[target]}
          triggerRef={trigger}
          onClose={() => setTarget(undefined)}
          onConfirm={() => purge.mutate([target.file_id])}
        />
      )}
    </section>
  );
}
