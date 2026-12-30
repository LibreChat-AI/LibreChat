import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Constants, QueryKeys, ResourceType, projectFilesEnabled } from 'librechat-data-provider';
import { ChevronLeft, ScrollText, ArrowUpDown, Check, Pencil, Plus, Settings } from 'lucide-react';
import {
  Button,
  DropdownPopup,
  EmptyState,
  InfoHoverCard,
  Skeleton,
  TooltipAnchor,
  labelVariants,
} from '@librechat/client';
import type { ConversationListResponse, TPrincipal } from 'librechat-data-provider';
import type { RefObject } from 'react';
import {
  projectRights,
  useConversationsInfiniteQuery,
  useGetStartupConfig,
  useProjectRecheck,
  useProjectQuery,
  useLostProject,
} from '~/data-provider';
import {
  formatProjectAddedDate,
  formatProjectCount,
  formatSharedBy,
  getProjectErrorStatus,
} from './format';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import ProjectInstructionsDialog from './ProjectInstructionsDialog';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import ProjectSettingsDialog from './ProjectSettingsDialog';
import { useKeptFailure } from '~/hooks/useLoadFailure';
import Back from '~/components/Workspace/Page/Back';
import { useLocalize, useNewConvo } from '~/hooks';
import LoadError from '~/components/ui/LoadError';
import ProjectResources from './ProjectResources';
import { clearMessagesCache, cn } from '~/utils';
import ProjectChatList from './ProjectChatList';
import HandOverDialog from './HandOverDialog';
import { useRefresh } from '~/components/ui';
import { FilesSkeleton } from './Skeletons';
import SharedChats from './SharedChats';
import { PROJECTS_PATH } from './links';
import { ProjectIcon } from './icon';
import store from '~/store';

type ChatSortField = 'updatedAt' | 'createdAt';

const SKELETON_CHAT_WIDTHS = ['w-44', 'w-56', 'w-48', 'w-60', 'w-40', 'w-52', 'w-56', 'w-44'];

/** Matches the final two-column desktop and stacked phone layout so content lands without shift. */
/** A section's heading row, as tall as with the button it carries. */
const SkeletonHeading = ({ width }: { width: string }) => (
  <div className="h-theme-button-sm flex items-center">
    <span className={cn('block', width)}>
      <Skeleton className="h-3 w-full rounded" />
    </span>
  </div>
);

function ProjectWorkspaceSkeleton({ label, panel }: { label: string; panel: boolean }) {
  return (
    <div role="status" aria-busy="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <span className="sr-only">{label}</span>
      <div className="mb-6 flex items-start gap-4" aria-hidden="true">
        <Skeleton className="size-12 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1">
          <div className="flex h-7 items-center">
            <Skeleton className="h-5 w-48 max-w-[60%] rounded" />
          </div>
          <div className="mt-0.5 flex h-lh items-center text-sm leading-relaxed">
            <Skeleton className="h-3.5 w-80 max-w-[85%] rounded" />
          </div>
        </div>
      </div>
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-8',
          !panel &&
            'lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(17rem,22rem)] lg:gap-12 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)]',
        )}
        aria-hidden="true"
      >
        <div className="flex flex-col gap-3">
          <SkeletonHeading width="w-14" />
          <div className="flex flex-col">
            {SKELETON_CHAT_WIDTHS.map((widthClass, index) => (
              <div key={index} className="flex h-9 items-center gap-2.5 px-2">
                <Skeleton className="size-4 shrink-0 rounded" />
                <span className={cn('block max-w-[70%]', widthClass)}>
                  <Skeleton className="h-3.5 w-full rounded" />
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-8">
          <div className="flex flex-col gap-2.5">
            <SkeletonHeading width="w-20" />
            <div className="text-sm leading-relaxed">
              {['w-full', 'w-11/12', 'w-4/5'].map((widthClass) => (
                <div key={widthClass} className="flex h-lh items-center">
                  <span className={cn('block', widthClass)}>
                    <Skeleton className="h-3.5 w-full rounded" />
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-3">
            <SkeletonHeading width="w-12" />
            <FilesSkeleton />
          </div>
        </div>
      </div>
    </div>
  );
}

type Panel = { projectId: string; onBack: () => void; openChat: (start: () => void) => void };

export default function ProjectWorkspace({ panel }: { panel?: Panel }) {
  const prefix = panel ? 'panel-project' : 'project';
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const run = useSetAtom(runPlaygroundAction);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const params = useParams();
  const projectId = panel?.projectId ?? params.projectId ?? '';
  const [searchParams, setSearchParams] = useSearchParams();
  const [sortBy, setSortBy] = useState<ChatSortField>('updatedAt');
  const [settingsProjectId, setSettingsProjectId] = useState<string | null>(null);
  const [initialSettingsField, setInitialSettingsField] = useState<'name' | 'description'>('name');
  const isSettingsOpen =
    settingsProjectId === projectId || (!panel && searchParams.get('edit') === '1');
  const [instructionsFor, setInstructionsFor] = useState<string>();
  const isInstructionsOpen = instructionsFor === projectId;
  const sortMenuId = useId();
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  /** Who the owner is about to make the owner. */
  const [nextOwner, setNextOwner] = useState<{
    member: TPrincipal;
    triggerRef: RefObject<HTMLElement>;
  } | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const descriptionButtonRef = useRef<HTMLButtonElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const instructionsButtonRef = useRef<HTMLButtonElement>(null);
  const {
    data: project,
    isLoading: isProjectLoading,
    isError: isProjectError,
    error: projectError,
    isFetching: isProjectFetching,
    refetch: refetchProject,
  } = useProjectQuery(projectId);
  const projectRetry = useRefresh(
    {
      isError: isProjectError,
      isFetching: isProjectFetching,
      refetch: () => void refetchProject(),
    },
    projectId,
  );
  const projectFailure = useKeptFailure(projectError, projectRetry);
  useProjectRecheck(projectId);
  const followLost = useLostProject();
  /** A project that was here and now answers not found: deleted, or no longer shared. */
  const isLost = projectRetry.failed && getProjectErrorStatus(projectError) === 404;
  useEffect(() => {
    if (isLost) {
      followLost(projectId);
    }
  }, [isLost, projectId, followLost]);
  /** An edit dialog stays over the page until it is closed, so typed text can still be copied,
   *  also when the person is no longer an editor. */
  const editorOf = useRef<string>();
  const { data: startupConfig } = useGetStartupConfig();
  const isRagEnabled = startupConfig?.ragEnabled === true;
  /** A limit of 0 turns the field off for the deployment: no editor, and nothing shown. */
  const hasInstructions = startupConfig?.projects?.maxInstructionsLength !== 0;
  const hasDescription = startupConfig?.projects?.maxDescriptionLength !== 0;
  const hasFiles = isRagEnabled && projectFilesEnabled(startupConfig?.projects);
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const { newConversation } = useNewConvo();
  const activeProjectId = project?._id;

  const openSettings = (field: 'name' | 'description', trigger?: HTMLButtonElement | null) => {
    settingsTriggerRef.current = trigger ?? settingsButtonRef.current;
    setInitialSettingsField(field);
    setSettingsProjectId(projectId);
  };

  const handleSettingsOpenChange = (open: boolean) => {
    setSettingsProjectId(open ? projectId : null);
    if (!panel && !open && searchParams.has('edit')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('edit');
      setSearchParams(nextParams, { replace: true });
    }
  };

  const sortOptions = useMemo(
    () => [
      { value: 'updatedAt' as const, label: localize('com_ui_sort_recent') },
      { value: 'createdAt' as const, label: localize('com_ui_sort_created') },
    ],
    [localize],
  );
  const selectedSortLabel =
    sortOptions.find((option) => option.value === sortBy)?.label ?? localize('com_ui_sort_recent');

  const {
    data,
    fetchNextPage,
    isFetching: isConversationsFetching,
    isFetchingNextPage,
    isLoading: isConversationsLoading,
    isError: isConversationsError,
    error: conversationsError,
    refetch: refetchConversations,
  } = useConversationsInfiniteQuery(
    {
      projectId: activeProjectId,
      sortBy,
      sortDirection: 'desc',
    },
    {
      enabled: Boolean(activeProjectId),
      staleTime: 30000,
      cacheTime: 300000,
    },
  );

  const chatsScopeKey = `${activeProjectId ?? ''}\u0000${sortBy}`;
  const [failedChatPageKeys, setFailedChatPageKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const chatsPageInFlightRef = useRef(false);
  const chatsNextPageFailed = failedChatPageKeys.has(chatsScopeKey);

  useEffect(() => {
    if (
      !isConversationsError ||
      (isConversationsFetching && !chatsPageInFlightRef.current && !isFetchingNextPage)
    ) {
      setFailedChatPageKeys((previous) => {
        if (!previous.has(chatsScopeKey)) {
          return previous;
        }
        const next = new Set(previous);
        next.delete(chatsScopeKey);
        return next;
      });
    }
  }, [chatsScopeKey, isConversationsError, isConversationsFetching, isFetchingNextPage]);

  const conversations = useMemo(
    () => data?.pages.flatMap((page) => page.conversations) ?? [],
    [data?.pages],
  );

  const hasNextPage = useMemo(() => {
    const pages = data?.pages;
    if (!pages?.length) {
      return false;
    }
    const lastPage: ConversationListResponse = pages[pages.length - 1];
    return lastPage.nextCursor !== null;
  }, [data?.pages]);

  const loadMoreChats = useCallback(() => {
    if (!hasNextPage || isConversationsFetching) {
      return;
    }
    const requestKey = chatsScopeKey;
    chatsPageInFlightRef.current = true;
    void fetchNextPage({ cancelRefetch: false })
      .then((result) => {
        setFailedChatPageKeys((previous) => {
          if (result.isError === previous.has(requestKey)) {
            return previous;
          }
          const next = new Set(previous);
          if (result.isError) {
            next.add(requestKey);
          } else {
            next.delete(requestKey);
          }
          return next;
        });
      })
      .finally(() => {
        chatsPageInFlightRef.current = false;
      });
  }, [chatsScopeKey, fetchNextPage, hasNextPage, isConversationsFetching]);

  const handleRetryChats = useCallback(() => {
    if (conversations.length > 0 && chatsNextPageFailed) {
      loadMoreChats();
      return;
    }
    void refetchConversations();
  }, [chatsNextPageFailed, conversations.length, loadMoreChats, refetchConversations]);

  const startProjectChat = useCallback(() => {
    if (!activeProjectId) {
      return;
    }
    const start = () =>
      run(() => {
        clearMessagesCache(queryClient, conversation?.conversationId);
        queryClient.invalidateQueries([QueryKeys.messages]);
        navigate(`/c/${Constants.NEW_CONVO}?projectId=${encodeURIComponent(activeProjectId)}`);
        newConversation({ template: { chatProjectId: activeProjectId } });
      });
    if (panel) {
      panel.openChat(start);
    } else {
      start();
    }
  }, [
    panel,
    run,
    activeProjectId,
    conversation?.conversationId,
    navigate,
    newConversation,
    queryClient,
  ]);

  /** Every state leads back to the list from the page bar, the way an editor page does. */
  const back = (name: string) =>
    panel ? (
      <TooltipAnchor
        description={localize('com_ui_all_projects')}
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={panel.onBack}
            aria-label={localize('com_ui_all_projects')}
          >
            <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          </Button>
        }
      />
    ) : (
      <Back
        parent={localize('com_ui_projects')}
        backLabel={localize('com_ui_all_projects')}
        name={name}
        unsaved={false}
        onLeave={() => navigate(PROJECTS_PATH)}
        onSaveAndLeave={(leave) => leave()}
      />
    );

  if (isProjectLoading && !projectRetry.failed) {
    return (
      <>
        {back(localize('com_ui_project'))}
        {/* As wide as the page's actions, so on a phone the row they take is there from the start. */}
        {!panel && (
          <WorkspaceActions>
            <Skeleton className="h-9 w-48 rounded-lg" aria-hidden="true" />
          </WorkspaceActions>
        )}
        <ProjectWorkspaceSkeleton panel={Boolean(panel)} label={localize('com_ui_loading')} />
      </>
    );
  }

  const isHeld = editorOf.current === projectId && (isSettingsOpen || isInstructionsOpen);
  if (!project || (isLost && !isHeld)) {
    const projectErrorStatus = projectFailure
      ? getProjectErrorStatus(projectFailure.error)
      : undefined;
    if (projectFailure && projectErrorStatus !== 404) {
      return (
        <>
          {back(localize('com_ui_project'))}
          <div className="flex flex-1 flex-col">
            <LoadError
              title={localize(
                projectErrorStatus === 403
                  ? 'com_ui_projects_permission_error'
                  : 'com_ui_project_load_error',
              )}
              failure={projectFailure}
            />
          </div>
        </>
      );
    }

    return (
      <>
        {back(localize('com_ui_project'))}
        <EmptyState icon={ProjectIcon} title={localize('com_ui_project_not_found')} />
      </>
    );
  }

  const { canEdit, canShare, canDelete } = projectRights(project);
  if (canEdit) {
    editorOf.current = project._id;
  }
  const couldEdit = editorOf.current === project._id;
  const instructionsDate = formatProjectAddedDate(project.instructionsAt, locale);
  const hasInstructionText = Boolean(project.instructions?.trim());
  const hasDetailsColumn = hasInstructions || hasFiles;
  const chatCount = project.conversationCount ?? 0;
  const showChatMeta = chatCount > 0 || conversations.length > 0;

  const actions = (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="shrink-0"
        onClick={startProjectChat}
        aria-label={localize('com_ui_new_chat_in_project', { name: project.name })}
      >
        <Plus className="size-4" aria-hidden="true" />
        {!panel && <span className="hidden sm:inline">{localize('com_ui_new_chat')}</span>}
      </Button>
      {canShare && (
        <GenericGrantAccessDialog
          compact
          resourceDbId={project._id}
          resourceName={project.name}
          resourceType={ResourceType.PROJECT}
          sharedWith={project.sharedWith}
          onGrantAccess={() => queryClient.invalidateQueries([QueryKeys.project, project._id])}
          onMakeOwner={(member, triggerRef) => setNextOwner({ member, triggerRef })}
          notice={
            <p className="text-text-secondary text-sm">{localize('com_ui_project_share_notice')}</p>
          }
        />
      )}
      {canEdit && (
        <TooltipAnchor
          description={localize('com_ui_project_settings')}
          side="bottom"
          render={
            <Button
              ref={settingsButtonRef}
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0"
              aria-label={localize('com_ui_project_settings')}
              onClick={(event) => openSettings('name', event.currentTarget)}
            >
              <Settings className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
    </>
  );
  return (
    <section
      aria-label={project.name}
      data-workspace-panes=""
      className="text-text-primary flex h-full min-h-0 min-w-0 flex-col"
    >
      {panel ? (
        <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
          {back(project.name)}
          <div className="flex items-center">{actions}</div>
        </div>
      ) : (
        <>
          {back(project.name)}
          <WorkspaceActions>{actions}</WorkspaceActions>
        </>
      )}

      {(canEdit || (couldEdit && isSettingsOpen)) && (
        <ProjectSettingsDialog
          open={isSettingsOpen}
          onOpenChange={handleSettingsOpenChange}
          project={project}
          initialField={initialSettingsField}
          showDelete={canDelete}
          onDeleted={panel?.onBack}
          triggerRef={settingsTriggerRef}
          fallbackTriggerRef={settingsButtonRef}
        />
      )}
      {(canEdit || (couldEdit && isInstructionsOpen)) && hasInstructions && (
        <ProjectInstructionsDialog
          open={isInstructionsOpen}
          onOpenChange={(next) => setInstructionsFor(next ? projectId : undefined)}
          project={project}
          triggerRef={instructionsButtonRef}
        />
      )}

      {canShare && (
        <HandOverDialog
          project={project}
          member={nextOwner?.member ?? null}
          triggerRef={nextOwner?.triggerRef}
          onClose={() => setNextOwner(null)}
          onDone={(left) => {
            setNextOwner(null);
            if (left) {
              (panel?.onBack ?? (() => navigate(PROJECTS_PATH)))();
            }
          }}
        />
      )}

      <div className="mb-6 flex min-w-0 items-start gap-4">
        <span className="bg-surface-tertiary text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-xl">
          <ProjectIcon className="size-6" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h2
            dir="auto"
            className="line-clamp-2 min-w-0 text-xl font-semibold tracking-tight wrap-anywhere md:line-clamp-1"
          >
            {project.name}
          </h2>
          {project.owner != null && (
            <p dir="auto" className="text-text-secondary mt-0.5 text-xs">
              {localize('com_ui_project_shared_role', {
                shared: formatSharedBy(localize, project.owner),
                role: localize(canEdit ? 'com_ui_role_editor' : 'com_ui_role_viewer'),
              })}
            </p>
          )}
          {hasDescription &&
            (project.description || !canEdit ? (
              <p
                dir="auto"
                className="text-text-secondary mt-0.5 line-clamp-3 min-w-0 text-sm leading-relaxed wrap-anywhere"
              >
                {project.description}
              </p>
            ) : (
              <Button
                ref={descriptionButtonRef}
                type="button"
                variant="inline-link"
                onClick={(event) => openSettings('description', event.currentTarget)}
                className="mt-1"
              >
                {localize('com_ui_add_description')}
              </Button>
            ))}
        </div>
      </div>

      <div
        className={cn(
          /* The inset keeps the focus ring of a button at the edge from being cut off. */
          '-mx-1 -mt-1 flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-1 pt-1 pb-4',
          !panel && 'lg:overflow-hidden lg:pb-0',
          !panel &&
            hasDetailsColumn &&
            'lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(17rem,22rem)] lg:gap-12 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)]',
        )}
      >
        <section
          id={`${prefix}-chats`}
          className={cn(
            'flex min-w-0 flex-col',
            /* Above the details it is as tall as its chats, so nothing blank parts the two. */
            hasDetailsColumn ? 'shrink-0' : 'min-h-[24rem] flex-1',
            !panel && 'lg:min-h-0 lg:flex-1',
          )}
          aria-labelledby={`${prefix}-chats-heading`}
        >
          <SharedChats openChat={panel?.openChat} key={project._id} project={project} />
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 id={`${prefix}-chats-heading`} className="flex items-baseline gap-2">
              <span className={labelVariants({ variant: 'section' })}>
                {localize('com_ui_chats')}
              </span>
              {showChatMeta && project.conversationCount != null && (
                <span className="text-text-tertiary text-xs font-normal tabular-nums">
                  {formatProjectCount(chatCount, locale)}
                </span>
              )}
            </h2>
            {showChatMeta && (
              <DropdownPopup
                portal={true}
                focusLoop={true}
                unmountOnHide={true}
                menuId={sortMenuId}
                isOpen={isSortMenuOpen}
                setIsOpen={setIsSortMenuOpen}
                trigger={
                  <Ariakit.MenuButton
                    aria-label={localize('com_ui_sort_chats_by')}
                    render={<Button type="button" variant="ghost" size="sm" />}
                  >
                    <ArrowUpDown className="size-3.5" aria-hidden="true" />
                    {selectedSortLabel}
                  </Ariakit.MenuButton>
                }
                items={sortOptions.map((option) => ({
                  label: option.label,
                  ariaChecked: sortBy === option.value,
                  icon:
                    sortBy === option.value ? (
                      <Check className="text-text-secondary size-4" aria-hidden="true" />
                    ) : (
                      <span className="size-4" aria-hidden="true" />
                    ),
                  onClick: () => setSortBy(option.value),
                }))}
              />
            )}
          </div>
          <ProjectChatList
            key={projectId}
            openChat={panel?.openChat}
            conversations={conversations}
            isLoading={isConversationsLoading}
            isFetchingNextPage={isFetchingNextPage}
            hasNextPage={hasNextPage}
            isError={isConversationsError}
            error={conversationsError}
            isRetrying={isConversationsFetching}
            sortBy={sortBy}
            emptyLabel={localize('com_ui_no_project_chats')}
            loadMore={loadMoreChats}
            onRetry={handleRetryChats}
          />
        </section>

        {hasDetailsColumn && (
          <div
            id={`${prefix}-details`}
            className={cn(
              'flex min-w-0 flex-col gap-8',
              !panel && 'lg:-mx-1 lg:-mt-1 lg:min-h-0 lg:overflow-y-auto lg:px-1 lg:pt-1',
            )}
          >
            {hasInstructions && (
              <section
                className="flex min-w-0 flex-col gap-2.5"
                aria-labelledby={`${prefix}-instructions-heading`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <h2
                      id={`${prefix}-instructions-heading`}
                      className={labelVariants({ variant: 'section' })}
                    >
                      {localize('com_ui_project_instructions')}
                    </h2>
                    <InfoHoverCard
                      text={localize('com_ui_project_instructions_future_turns')}
                      label={localize('com_ui_project_instructions_info')}
                    />
                  </div>
                  {canEdit && (
                    <Button
                      ref={instructionsButtonRef}
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={localize('com_ui_project_edit_instructions')}
                      onClick={() => setInstructionsFor(projectId)}
                    >
                      {hasInstructionText ? (
                        <>
                          <Pencil className="size-3.5" aria-hidden="true" />
                          {localize('com_ui_edit')}
                        </>
                      ) : (
                        <>
                          <Plus className="size-3.5" aria-hidden="true" />
                          {localize('com_ui_add')}
                        </>
                      )}
                    </Button>
                  )}
                </div>
                {hasInstructionText ? (
                  <p
                    dir="auto"
                    className="text-text-primary text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap"
                  >
                    {project.instructions}
                  </p>
                ) : (
                  <EmptyState icon={ScrollText} title={localize('com_ui_none_yet')} />
                )}
                {project.instructionsEditor && instructionsDate && (
                  <p className="text-text-tertiary text-xs">
                    {localize('com_ui_project_instructions_changed', {
                      name: project.instructionsEditor,
                      date: instructionsDate.label,
                    })}
                  </p>
                )}
              </section>
            )}

            {hasFiles && (
              <ProjectResources
                headingId={`${prefix}-resources-heading`}
                key={project._id}
                project={project}
                canEdit={canEdit}
              />
            )}
          </div>
        )}
      </div>
    </section>
  );
}
