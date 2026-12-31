import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { CheckCircle2, FileUp, TriangleAlert } from 'lucide-react';
import { Button, ErrorCard, Progress, Spinner } from '@librechat/client';
import type { ConversationImportJob } from 'librechat-data-provider';
import { importAccount, useConversationImport } from '~/data-provider/Imports';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const errors = {
  invalid: 'com_ui_import_conversation_file_type_error',
  limit: 'com_ui_import_limit',
  blocked: 'com_ui_import_blocked',
  expired: 'com_ui_import_expired',
  failed: 'com_ui_import_conversation_error',
} as const;

function useDescription(job?: ConversationImportJob | null) {
  const localize = useLocalize();
  if (!job) {
    return localize('com_ui_import_drop');
  }
  switch (job.state) {
    case 'inspecting':
      return localize('com_ui_import_inspecting', { 0: job.total });
    case 'ready':
      return localize('com_ui_import_ready', {
        0: job.format ?? '',
        count: job.total,
      });
    case 'importing':
      return localize('com_ui_import_progress', { 0: job.imported + job.skipped, 1: job.total });
    case 'cancelling':
      return localize('com_ui_import_cancelling');
    case 'cancelled':
      return localize('com_ui_import_cancelled', { 0: job.imported });
    case 'completed':
      return localize('com_ui_import_conversation_success', { 0: job.imported, 1: job.skipped });
    case 'failed':
      return (
        localize(errors[job.error ?? 'failed']) +
        ' ' +
        localize('com_ui_import_saved', { 0: job.imported })
      );
  }
}

function Panel({ owner }: { owner: string }) {
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [warning, setWarning] = useState('');
  const { data: config } = useGetStartupConfig();
  const { status, change, error } = useConversationImport(owner);
  const statusFailure = useQueryFailure(status, owner);
  const job = status.data?.job;
  const description = useDescription(job);
  const pending = change.isLoading;
  const busy = pending || (status.isLoading && statusFailure == null);
  const uploading = !job && pending;
  const failed = job?.state === 'failed';
  const finished = failed || job?.state === 'completed' || job?.state === 'cancelled';
  const label = localize('com_ui_settings_label_import');

  function select(files: FileList | null) {
    if (!files?.length || busy || job || statusFailure != null) {
      return;
    }
    const max = config?.conversationImportMaxFileSize;
    if (files.length !== 1) {
      setWarning(localize('com_ui_import_single'));
    } else if (max && files[0].size > max) {
      setWarning(localize('com_error_files_upload_too_large', { 0: (max / 1024 ** 2).toFixed(2) }));
    } else {
      setWarning('');
      change.mutate(files[0]);
    }
  }

  function detail(): string | null {
    if (warning) {
      return warning;
    }
    if (error) {
      if (isAxiosError(error) && error.response?.status === 409) {
        return localize('com_ui_import_busy');
      }
      return localize('com_ui_import_conversation_upload_error');
    }
    if (status.isLoading && statusFailure == null) {
      return localize('com_ui_loading');
    }
    if (statusFailure != null && !job) {
      return null;
    }
    return uploading ? localize('com_ui_import_uploading') : description;
  }

  function controls() {
    if (!job) {
      if (statusFailure != null) {
        return null;
      }
      return (
        <Button variant="outline" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? (
            <Spinner className="me-1 size-4" />
          ) : (
            <FileUp className="me-1 size-4" aria-hidden />
          )}
          {localize('com_ui_import_choose')}
        </Button>
      );
    }
    if (finished) {
      return (
        <Button
          variant="outline"
          disabled={pending}
          onClick={() => change.mutate({ id: job.id, action: 'dismiss' })}
        >
          {localize(failed ? 'com_ui_dismiss' : 'com_ui_done')}
        </Button>
      );
    }
    return (
      <>
        <Button
          variant="outline"
          disabled={pending || job.state === 'cancelling'}
          onClick={() => change.mutate({ id: job.id, action: 'cancel' })}
        >
          {localize('com_ui_cancel')}
        </Button>
        {job.state === 'ready' && (
          <Button
            variant="submit"
            disabled={pending}
            onClick={() => change.mutate({ id: job.id, action: 'confirm' })}
          >
            {localize('com_ui_import')}
          </Button>
        )}
      </>
    );
  }

  const alert = Boolean(failed || warning || error);
  const detailText = detail();
  return (
    <div
      className="space-y-2"
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy && !job && statusFailure == null) {
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        select(event.dataTransfer.files);
      }}
    >
      <Row
        className={cn(dragging && 'bg-surface-hover')}
        label={label}
        heading="h3"
        info={localize('com_ui_import_help')}
        description={
          detailText != null ? (
            <span role={alert ? 'alert' : 'status'} className="flex items-center gap-1">
              {alert && <TriangleAlert className="text-status-error size-4 shrink-0" aria-hidden />}
              {!alert && job?.state === 'completed' && (
                <CheckCircle2 className="size-4 shrink-0" aria-hidden />
              )}
              {detailText}
            </span>
          ) : undefined
        }
        slider={
          job?.state === 'importing' && job.total > 0 ? (
            <Progress aria-label={label} value={(100 * (job.imported + job.skipped)) / job.total} />
          ) : undefined
        }
      >
        {controls()}
        <input
          ref={input}
          type="file"
          hidden
          accept=".json,.zip"
          onChange={(event) => {
            select(event.currentTarget.files);
            event.currentTarget.value = '';
          }}
        />
      </Row>
      {statusFailure != null && (
        <ErrorCard
          message={localize('com_ui_import_status_error')}
          manualRetryFailed={statusFailure.manualRetryFailed}
          action={retryAction(statusFailure, localize('com_ui_retry'))}
        />
      )}
    </div>
  );
}

export default function ImportConversations() {
  const { user } = useAuthContext();
  if (!user) {
    return null;
  }
  const owner = importAccount(user);
  return <Panel key={owner} owner={owner} />;
}
