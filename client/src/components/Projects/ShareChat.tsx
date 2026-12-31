import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getToolDisplayLabel } from '@librechat/chat';
import {
  Alert,
  Label,
  Button,
  Switch,
  Spinner,
  Skeleton,
  ErrorCard,
  Separator,
  ControlCombobox,
  useToastContext,
} from '@librechat/client';
import type { TProjectChatStatus } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useProjectName,
  useProjectQuery,
  useProjectsInfiniteQuery,
  useProjectChatStatusQuery,
  useStopProjectChatMutation,
  useShareProjectChatMutation,
  useAssignConversationToProjectMutation,
} from '~/data-provider';
import { getResponseErrorCode, getResponseStatus } from '~/utils/errors';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { listedProjects } from '~/data-provider/Projects/lists';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { formatProjectAddedDate } from './format';
import { ProjectIcon } from './icon';

/** Why sharing was refused, by the code of the server or of the dialog's own look at the chat. */
const REASONS = new Map<unknown, TranslationKeys>([
  ['temporary', 'com_ui_project_chat_temporary'],
  ['changing', 'com_ui_share_target_not_saved'],
  ['target_not_found', 'com_ui_share_target_not_saved'],
  ['TARGET_MESSAGE_NOT_FOUND', 'com_ui_share_target_not_saved'],
  ['NO_MESSAGES', 'com_ui_share_no_messages'],
  ['empty', 'com_ui_share_no_messages'],
]);

const reasonFor = (error: unknown): TranslationKeys =>
  REASONS.get(
    getResponseErrorCode(error) ?? (error instanceof Error && 'code' in error ? error.code : null),
  ) ?? 'com_ui_project_chat_error';

/** Picks the project for a chat that is in none. */
function Picker({
  value,
  onChange,
  portal,
}: {
  value: string;
  onChange: (projectId: string) => void;
  portal?: HTMLElement | null;
}) {
  const localize = useLocalize();
  const query = useProjectsInfiniteQuery({ sortBy: 'name', sortDirection: 'asc', limit: 100 });
  const { data, isLoading, hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  const failure = useQueryFailure(query);
  const projects = listedProjects(data);
  if (failure != null && projects.length === 0) {
    return (
      <ErrorCard
        inline
        message={localize('com_ui_projects_load_error')}
        manualRetryFailed={failure.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
      />
    );
  }
  if (!isLoading && projects.length === 0) {
    return <p className="text-text-secondary text-sm">{localize('com_ui_no_projects')}</p>;
  }
  return (
    <>
      <ControlCombobox
        variant="field"
        isCollapsed={false}
        popoverEdge="medium"
        portalElement={portal ?? undefined}
        disabled={isLoading}
        selectedValue={value}
        displayValue={projects.find(({ _id }) => _id === value)?.name}
        items={projects.map(({ _id, name }) => ({ value: _id, label: name }))}
        setValue={onChange}
        ariaLabel={localize('com_ui_project')}
        selectPlaceholder={localize('com_ui_select_project')}
      />
      {failure != null && (
        <ErrorCard
          inline
          message={localize('com_ui_projects_load_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {hasNextPage && failure == null && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={isFetchingNextPage}
          onClick={() => void fetchNextPage({ cancelRefetch: false })}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
    </>
  );
}

/** Who reads the chat: whoever can open the project, now and later. */
function Audience({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const name = useProjectName(projectId);
  const { data: project } = useProjectQuery(projectId);
  return (
    <p dir="auto" className="text-sm wrap-anywhere">
      {project?.sharedWith === 0
        ? localize('com_ui_project_chat_audience_owner')
        : localize('com_ui_project_chat_audience', {
            name: name ?? localize('com_ui_project'),
          })}
    </p>
  );
}

function Contents({ status: { messages, tools } }: { status: TProjectChatStatus }) {
  const localize = useLocalize();
  const names = [...new Set(tools.map((tool) => getToolDisplayLabel(tool, localize)))];
  return (
    <p className="text-text-secondary text-sm wrap-anywhere">
      {localize('com_ui_project_chat_messages', { count: messages })}{' '}
      {tools.length > 0 && (
        <>{localize('com_ui_project_chat_tools', { tools: names.join(', ') })} </>
      )}
      {localize('com_ui_project_chat_copies')}
    </p>
  );
}

/**
 * The part of a chat's share dialog that shares it with its project. Members read what was there
 * at that moment, until the author updates or ends it. Somebody who may not share still sees a
 * chat they shared before, so that they can end it.
 */
export default function ShareChat({
  conversationId,
  targetMessageId,
  resolveTarget,
  divided = false,
  portal,
}: {
  conversationId: string;
  /** The end of the branch on screen; absent for a chat that is not open. */
  targetMessageId?: string;
  /** Finds that end again when sharing, once its message is saved. */
  resolveTarget?: () => Promise<string>;
  /** Draws a line below, when another way to share follows. */
  divided?: boolean;
  /** Where lists open, inside the dialog that traps the focus. */
  portal?: HTMLElement | null;
}) {
  const id = useId();
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { showToast } = useToastContext();
  const { canShareChats } = useProjectsAccess();
  const query = useProjectChatStatusQuery(conversationId, { targetMessageId });
  const statusFailure = useQueryFailure(query, `${conversationId}:${targetMessageId ?? ''}`);
  const assign = useAssignConversationToProjectMutation();
  const share = useShareProjectChatMutation();
  const stop = useStopProjectChatMutation();
  const section = useRef<HTMLElement>(null);
  const [picked, setPicked] = useState('');
  const [files, setFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const status = query.data;
  const shared = status?.shared;
  const name = useProjectName(shared?.detached ? null : shared?.projectId);
  const choice = shared?.files;

  useEffect(() => {
    setPicked('');
    setFailure('');
  }, [conversationId]);

  /** The choice the chat was shared with, on for one that is not shared. */
  useEffect(() => {
    setFiles(choice ?? true);
  }, [conversationId, choice]);

  const frame = (children: ReactNode) => (
    <>
      <section
        ref={section}
        tabIndex={-1}
        aria-labelledby={`${id}-heading`}
        aria-busy={status == null}
        className="space-y-3 outline-hidden"
      >
        <h3 id={`${id}-heading`} className="flex items-center gap-2 text-sm font-medium">
          <ProjectIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          {localize('com_ui_project_chat_share')}
        </h3>
        {children}
      </section>
      {divided && <Separator />}
    </>
  );

  if (status == null) {
    /** Without the right to share, only a chat that is shared has something to show here, and one
     *  the server does not know has nothing. */
    if (
      !canShareChats ||
      (statusFailure != null && getResponseStatus(statusFailure.error) === 404)
    ) {
      return null;
    }
    return frame(
      statusFailure != null ? (
        <ErrorCard
          inline
          message={localize('com_ui_project_chat_load_error')}
          manualRetryFailed={statusFailure.manualRetryFailed}
          action={retryAction(statusFailure, localize('com_ui_retry'))}
        />
      ) : (
        <div role="status" aria-label={localize('com_ui_loading')} className="space-y-2">
          <Skeleton className="h-4 w-3/4 rounded" />
          <Skeleton className="h-4 w-full rounded" />
        </div>
      ),
    );
  }
  if (!shared && (!canShareChats || status.temporary)) {
    return null;
  }

  const isUnfiled = !shared && status.projectId == null;
  const canSubmit = canShareChats && shared?.detached !== true;
  const projectId = shared?.projectId ?? status.projectId ?? picked;

  /** The button that was pressed may be gone afterwards. */
  const settle = (message: TranslationKeys) => {
    showToast({ status: 'success', message: localize(message) });
    section.current?.focus();
  };

  const submit = async () => {
    setBusy(true);
    setFailure('');
    let isAdded = false;
    try {
      const target = await resolveTarget?.();
      if (isUnfiled) {
        await assign.mutateAsync({ conversationId, projectId });
        isAdded = true;
      }
      await share.mutateAsync({
        projectId,
        conversationId,
        targetMessageId: target ?? targetMessageId,
        ...(status.canIncludeFiles && { files }),
      });
      settle(shared ? 'com_ui_project_chat_updated' : 'com_ui_project_chat_shared');
    } catch (error) {
      const reason = localize(reasonFor(error));
      setFailure(isAdded ? `${localize('com_ui_project_chat_only_added')} ${reason}` : reason);
    } finally {
      setBusy(false);
    }
  };

  const end = async () => {
    if (!shared) {
      return;
    }
    setFailure('');
    try {
      await stop.mutateAsync({ projectId: shared.projectId, chatId: shared.chatId });
      settle('com_ui_project_chat_stopped');
    } catch {
      setFailure(localize('com_ui_project_chat_stop_error'));
    }
  };

  const date = formatProjectAddedDate(shared?.updatedAt, i18n?.language || undefined)?.label ?? '';
  const isPending = busy || stop.isLoading;
  let action: TranslationKeys = 'com_ui_project_chat_share';
  if (shared) {
    action = 'com_ui_update';
  } else if (isUnfiled) {
    action = 'com_ui_project_chat_add_share';
  }

  return frame(
    <>
      {shared && (
        <p dir="auto" className="text-sm wrap-anywhere">
          {shared.detached
            ? localize('com_ui_project_chat_detached')
            : localize('com_ui_project_chat_since', {
                name: name ?? localize('com_ui_project'),
                date,
              })}
        </p>
      )}
      {shared != null && shared.newer > 0 && (
        <p className="text-text-secondary text-sm">
          {localize('com_ui_project_chat_newer', { count: shared.newer })}
        </p>
      )}
      {isUnfiled && <Picker value={picked} onChange={setPicked} portal={portal} />}
      {!shared && projectId !== '' && <Audience projectId={projectId} />}
      {!shared && <Contents status={status} />}
      {canSubmit && status.canIncludeFiles && status.files > 0 && (
        <div className="flex items-center justify-between gap-4">
          <Label id={`${id}-files-label`} htmlFor={`${id}-files`} className="cursor-pointer">
            {localize('com_ui_project_chat_files', { count: status.files })}
          </Label>
          <Switch
            id={`${id}-files`}
            checked={files}
            disabled={isPending}
            onCheckedChange={setFiles}
            aria-labelledby={`${id}-files-label`}
          />
        </div>
      )}
      {statusFailure != null && (
        <ErrorCard
          inline
          message={localize('com_ui_project_chat_load_error')}
          manualRetryFailed={statusFailure.manualRetryFailed}
          action={retryAction(statusFailure, localize('com_ui_retry'))}
        />
      )}
      {failure !== '' && <Alert variant="error">{failure}</Alert>}
      <div className="flex flex-wrap justify-end gap-2">
        {shared && (
          <Button type="button" variant="outline" disabled={isPending} onClick={() => void end()}>
            {stop.isLoading && <Spinner className="size-4" />}
            {localize('com_ui_project_chat_stop')}
          </Button>
        )}
        {canSubmit && (
          <Button
            type="button"
            variant="submit"
            disabled={isPending || projectId === ''}
            aria-busy={busy || undefined}
            onClick={() => void submit()}
          >
            {busy && <Spinner className="size-4" />}
            {localize(action)}
          </Button>
        )}
      </div>
    </>,
  );
}
