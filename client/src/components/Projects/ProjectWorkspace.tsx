import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useDefaultLayout } from 'react-resizable-panels';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Constants, QueryKeys, projectFilesEnabled } from 'librechat-data-provider';
import {
  ArrowUpDown,
  Check,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  Button,
  DropdownPopup,
  EmptyState,
  InfoHoverCard,
  ResizableHandleAlt,
  ResizablePanel,
  ResizablePanelGroup,
  Spinner,
} from '@librechat/client';
import type { ConversationListResponse } from 'librechat-data-provider';
import {
  useConversationsInfiniteQuery,
  useGetStartupConfig,
  useProjectQuery,
} from '~/data-provider';
import { useElementSize, useLocalize, useNewConvo, useProjectPermissions } from '~/hooks';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { formatProjectCount, getProjectErrorStatus } from './format';
import ProjectInstructionsDialog from './ProjectInstructionsDialog';
import useDocumentDirection from '~/hooks/useDocumentDirection';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import ProjectDeleteDialog from './ProjectDeleteDialog';
import Back from '~/components/Workspace/Page/Back';
import ProjectResources from './ProjectResources';
import ProjectChatList from './ProjectChatList';
import { clearMessagesCache } from '~/utils';
import { ErrorCard } from '~/components/ui';
import ProjectEditor from './ProjectEditor';
import ShareProject from './ShareProject';
import { PROJECTS_PATH } from './links';
import { ProjectIcon } from './icon';
import store from '~/store';

type ChatSortField = 'updatedAt' | 'createdAt';

const WORKSPACE_PANEL_IDS_RTL = ['project-chats', 'project-details'];
const WORKSPACE_PANEL_IDS = ['project-details', 'project-chats'];
const DETAILS_PANEL_IDS_WITH_FILES = ['project-instructions', 'project-files'];
const DETAILS_PANEL_IDS = ['project-instructions'];
const DETAILS_PANEL_IDS_FILES_ONLY = ['project-files'];

/** Both separators grab from a band this wide, and the junction that moves all three
 *  panels is where the two bands cross: at the library's 10px default the crossing is
 *  only ~4.5px of aim, so the bands are widened to keep it comfortable. Both stay
 *  inside the 12px gutters flanking each separator, so no panel content is covered. */
const RESIZE_TARGET_SIZE = { coarse: 32, fine: 22 };

/** A section is its header plus an empty-state card (badge, two wrapped lines); shrinking
 *  a panel past that would scroll chrome that has nothing to scroll, so the drag stops
 *  here instead. Panels holding content still scroll, which is the point of scrolling.
 *  The cap preserves that floor when the group is tall while the measured group height
 *  keeps both panels' floors feasible in short viewports. */
const DETAILS_PANEL_MAX_MIN_SIZE = 240;
const DETAILS_PANEL_HANDLE_ALLOWANCE = 1;

export default function ProjectWorkspace() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const run = useSetAtom(runPlaygroundAction);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { projectId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const [sortBy, setSortBy] = useState<ChatSortField>('updatedAt');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [initialEditField, setInitialEditField] = useState<'name' | 'description'>('name');
  const isEditRequested = editingProjectId === projectId || searchParams.get('edit') === '1';
  const [isInstructionsOpen, setIsInstructionsOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const projectMenuId = useId();
  const sortMenuId = useId();
  const [isProjectMenuOpen, setIsProjectMenuOpen] = useState(false);
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const descriptionButtonRef = useRef<HTMLButtonElement>(null);
  const deleteMenuRef = useRef<HTMLButtonElement>(null);
  const instructionsButtonRef = useRef<HTMLButtonElement>(null);
  const {
    data: project,
    isLoading: isProjectLoading,
    isError: isProjectError,
    error: projectError,
    isFetching: isProjectFetching,
    refetch: refetchProject,
  } = useProjectQuery(projectId);
  const permissions = useProjectPermissions(project);
  const { data: startupConfig } = useGetStartupConfig();
  const isRagEnabled = startupConfig?.ragEnabled === true;
  /** A limit of 0 turns the field off for the deployment: no editor, and nothing shown. */
  const hasInstructions = startupConfig?.projects?.maxInstructionsLength !== 0;
  const hasDescription = startupConfig?.projects?.maxDescriptionLength !== 0;
  const hasFiles = isRagEnabled && projectFilesEnabled(startupConfig?.projects);
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const { newConversation } = useNewConvo();
  const activeProjectId = project?._id;
  const isSmallScreen = useDrawerViewport();

  /** Panel sizes are a workspace-wide preference, so they persist per browser
   *  rather than per project; the files panel keys its own layout so hiding it
   *  (no RAG service) does not overwrite the split used when it is present. */
  const direction = useDocumentDirection();
  const reversed = direction === 'rtl';
  const workspaceLayout = useDefaultLayout({
    id: 'project-workspace-layout',
    panelIds: reversed ? WORKSPACE_PANEL_IDS_RTL : WORKSPACE_PANEL_IDS,
    storage: localStorage,
  });
  let detailsPanelIds = hasFiles ? DETAILS_PANEL_IDS_WITH_FILES : DETAILS_PANEL_IDS;
  if (!hasInstructions) {
    detailsPanelIds = DETAILS_PANEL_IDS_FILES_ONLY;
  }
  const detailsLayout = useDefaultLayout({
    id: 'project-details-layout',
    panelIds: detailsPanelIds,
    storage: localStorage,
  });
  const { ref: detailsGroupRef, height: detailsGroupHeight } = useElementSize<HTMLDivElement>();
  const detailsPanelMinSize = `${Math.min(
    DETAILS_PANEL_MAX_MIN_SIZE,
    Math.max(0, Math.floor((detailsGroupHeight - DETAILS_PANEL_HANDLE_ALLOWANCE) / 2)),
  )}px`;

  /** A viewer of a shared project cannot rename it, even via a stale `?edit=1` link. */
  const isEditOpen = isEditRequested && permissions.canEdit;

  const startEditing = (field: 'name' | 'description') => {
    setInitialEditField(field);
    setEditingProjectId(projectId);
  };

  const finishEditing = () => {
    setEditingProjectId(null);
    if (searchParams.has('edit')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('edit');
      setSearchParams(nextParams, { replace: true });
    }
    requestAnimationFrame(() => {
      const target = initialEditField === 'description' ? descriptionButtonRef : titleButtonRef;
      target.current?.focus();
    });
  };

  const sortOptions = useMemo(
    () => [
      { value: 'updatedAt' as const, label: localize('com_ui_sort_updated') },
      { value: 'createdAt' as const, label: localize('com_ui_sort_created') },
    ],
    [localize],
  );
  const selectedSortLabel =
    sortOptions.find((option) => option.value === sortBy)?.label ?? localize('com_ui_sort_updated');

  const {
    data,
    fetchNextPage,
    isFetching: isConversationsFetching,
    isFetchingNextPage,
    isLoading: isConversationsLoading,
    isError: isConversationsError,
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
    run(() => {
      clearMessagesCache(queryClient, conversation?.conversationId);
      queryClient.invalidateQueries([QueryKeys.messages]);
      navigate(`/c/${Constants.NEW_CONVO}?projectId=${encodeURIComponent(activeProjectId)}`);
      newConversation({ template: { chatProjectId: activeProjectId } });
    });
  }, [run, activeProjectId, conversation?.conversationId, navigate, newConversation, queryClient]);

  /** Every state leads back to the list from the page bar, the way an editor page does. */
  const back = (name: string) => (
    <Back
      parent={localize('com_ui_projects')}
      backLabel={localize('com_ui_all_projects')}
      name={name}
      unsaved={false}
      onLeave={() => navigate(PROJECTS_PATH)}
      onSaveAndLeave={(leave) => leave()}
    />
  );

  if (isProjectLoading && !isProjectError) {
    return (
      <>
        {back(localize('com_ui_project'))}
        <div role="status" className="flex flex-1 items-center justify-center">
          <Spinner />
          <span className="sr-only">{localize('com_ui_loading')}</span>
        </div>
      </>
    );
  }

  if (!project) {
    const projectErrorStatus = isProjectError ? getProjectErrorStatus(projectError) : undefined;
    if (isProjectError && projectErrorStatus !== 404) {
      return (
        <>
          {back(localize('com_ui_project'))}
          <div className="mx-auto w-full max-w-md pt-10">
            <ErrorCard
              message={
                projectErrorStatus === 403
                  ? localize('com_ui_projects_permission_error')
                  : localize('com_ui_project_load_error')
              }
              action={{
                label: localize('com_ui_retry'),
                onClick: () => void refetchProject(),
                disabled: isProjectFetching,
                'aria-busy': isProjectFetching,
              }}
            />
          </div>
        </>
      );
    }

    return (
      <>
        {back(localize('com_ui_project'))}
        <EmptyState icon={ProjectIcon} description={localize('com_ui_project_not_found')} />
      </>
    );
  }

  const detailsHeader = isEditOpen ? (
    <ProjectEditor
      key={project._id}
      project={project}
      inputRef={nameInputRef}
      initialField={initialEditField}
      onDone={finishEditing}
    />
  ) : (
    <div className="min-w-0">
      <div className="flex min-w-0 items-start gap-4">
        <span className="bg-surface-tertiary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl">
          <ProjectIcon className="size-5" aria-hidden="true" />
        </span>
        <h2 className="min-w-0 flex-1">
          {permissions.canEdit ? (
            <Button
              ref={titleButtonRef}
              type="button"
              variant="inline-edit"
              onClick={() => startEditing('name')}
              className="min-h-10 w-full min-w-0"
            >
              <span className="line-clamp-2 min-w-0 text-xl font-semibold tracking-tight wrap-anywhere md:line-clamp-1">
                {project.name}
              </span>
              <span className="sr-only">, {localize('com_ui_project_edit_name')}</span>
            </Button>
          ) : (
            <span className="flex min-h-10 items-center">
              <span className="line-clamp-2 min-w-0 text-xl font-semibold tracking-tight wrap-anywhere md:line-clamp-1">
                {project.name}
              </span>
            </span>
          )}
        </h2>
      </div>
      {permissions.isShared && (
        <p className="text-text-secondary mt-1 text-xs">
          {permissions.canEdit
            ? localize('com_ui_project_shared_with_you_edit')
            : localize('com_ui_project_shared_with_you')}
        </p>
      )}
      {permissions.canEdit && (
        <Button
          ref={descriptionButtonRef}
          type="button"
          variant="inline-edit"
          onClick={() => startEditing('description')}
          className="mt-1 min-h-10 w-full min-w-0"
          hidden={!hasDescription}
        >
          <span className="text-text-secondary line-clamp-3 min-w-0 text-sm leading-relaxed font-normal wrap-anywhere">
            {project.description || localize('com_ui_add_description')}
          </span>
          <span className="sr-only">, {localize('com_ui_project_edit_description')}</span>
        </Button>
      )}
      {!permissions.canEdit && hasDescription && project.description && (
        <p className="text-text-secondary mt-1 line-clamp-3 min-w-0 text-sm leading-relaxed wrap-anywhere">
          {project.description}
        </p>
      )}
    </div>
  );

  const instructionsSection = (
    <section
      className="border-border-light bg-surface-secondary flex h-full min-h-0 min-w-0 flex-col rounded-2xl border p-4"
      aria-labelledby="project-instructions-heading"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1">
          <h2 id="project-instructions-heading" className="text-text-primary text-sm font-semibold">
            {localize('com_ui_project_instructions')}
          </h2>
          <InfoHoverCard
            text={localize('com_ui_project_instructions_future_turns')}
            label={localize('com_ui_project_instructions_info')}
          />
        </div>
        {permissions.canEdit && (
          <Button
            ref={instructionsButtonRef}
            type="button"
            variant="ghost"
            size="sm"
            aria-label={localize('com_ui_project_edit_instructions')}
            onClick={() => setIsInstructionsOpen(true)}
          >
            <Pencil className="size-theme-icon" aria-hidden="true" />
            {localize('com_ui_edit')}
          </Button>
        )}
      </div>
      <div
        role="region"
        aria-label={localize('com_ui_project_instructions_preview')}
        tabIndex={project.instructions?.trim() ? 0 : undefined}
        className="focus-visible:ring-text-primary min-h-0 flex-1 overflow-y-auto rounded-md focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
      >
        {project.instructions?.trim() ? (
          <p className="text-text-secondary text-base leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {project.instructions}
          </p>
        ) : (
          <EmptyState
            icon={NotebookPen}
            description={localize('com_ui_project_no_instructions')}
            className="h-full"
          />
        )}
      </div>
    </section>
  );

  const chatsSection = (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col"
      aria-labelledby="project-chats-heading"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2
          id="project-chats-heading"
          className="text-text-primary flex items-baseline gap-2 text-sm font-semibold"
        >
          {localize('com_ui_chats')}
          <span className="text-text-secondary tabular-nums">
            {formatProjectCount(project.conversationCount, locale)}
          </span>
        </h2>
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
              className="aria-expanded:bg-surface-hover"
              render={<Button type="button" variant="ghost" size="sm" />}
            >
              <ArrowUpDown className="size-4" aria-hidden="true" />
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
      </div>
      <ProjectChatList
        conversations={conversations}
        isLoading={isConversationsLoading}
        isFetchingNextPage={isFetchingNextPage}
        hasNextPage={hasNextPage}
        isError={isConversationsError}
        isRetrying={isConversationsFetching}
        sortBy={sortBy}
        emptyLabel={localize('com_ui_no_project_chats')}
        loadMore={loadMoreChats}
        onRetry={handleRetryChats}
      />
    </section>
  );

  const filesSection = hasFiles ? (
    <ProjectResources key={project._id} project={project} canManage={permissions.canManageFiles} />
  ) : null;

  /** react-resizable-panels reads drag deltas physically, so under RTL the group
   *  stays LTR and renders these in reverse, each panel restoring the document
   *  direction for its content. */
  const workspacePanels = [
    <ResizablePanel
      key="details"
      id="project-details"
      {...(reversed ? { dir: direction } : {})}
      defaultSize="45"
      minSize="25"
      maxSize="70"
      className="min-w-0"
    >
      <div className="flex h-full min-h-0 min-w-0 flex-col gap-4 pb-2">
        <div className="pe-3">{detailsHeader}</div>
        {/** The gutter before the workspace separator lives on each section rather than
         *  this column, so the details group reaches the panel edge and its horizontal
         *  separator overlaps the vertical one. Dragging that overlap resizes both
         *  groups at once, which is what moves all three panels together. */}
        <div ref={detailsGroupRef} className="min-h-0 flex-1">
          <ResizablePanelGroup
            orientation="vertical"
            id="project-details-panels"
            defaultLayout={detailsLayout.defaultLayout}
            onLayoutChanged={detailsLayout.onLayoutChanged}
            resizeTargetMinimumSize={RESIZE_TARGET_SIZE}
            className="h-full"
          >
            {hasInstructions && (
              <ResizablePanel
                id="project-instructions"
                defaultSize="55"
                minSize={detailsPanelMinSize}
                className="min-h-0"
              >
                <div className="h-full pe-3 pb-3">{instructionsSection}</div>
              </ResizablePanel>
            )}
            {filesSection != null && (
              <>
                {hasInstructions && <ResizableHandleAlt withHandle />}
                <ResizablePanel
                  id="project-files"
                  defaultSize={hasInstructions ? '45' : '100'}
                  minSize={detailsPanelMinSize}
                  className="min-h-0"
                >
                  <div className="h-full pe-3 pt-3">{filesSection}</div>
                </ResizablePanel>
              </>
            )}
          </ResizablePanelGroup>
        </div>
      </div>
    </ResizablePanel>,
    /* The separator binds to its neighbours when it mounts, so it remounts with the order;
     * the panels keep their keys and their content. */
    <ResizableHandleAlt key={`handle-${direction}`} withHandle />,
    <ResizablePanel
      key="chats"
      id="project-chats"
      {...(reversed ? { dir: direction } : {})}
      defaultSize="55"
      minSize="30"
      className="min-w-0"
    >
      <div className="flex h-full min-h-0 min-w-0 flex-col ps-3 pb-2">{chatsSection}</div>
    </ResizablePanel>,
  ];

  return (
    <section
      aria-label={project.name}
      data-workspace-panes=""
      className="text-text-primary flex h-full min-h-0 min-w-0 flex-col"
    >
      {back(project.name)}
      <WorkspaceActions>
        <Button
          type="button"
          size="sm"
          variant="default"
          className="shrink-0"
          onClick={startProjectChat}
          aria-label={localize('com_ui_new_chat_in_project', { name: project.name })}
        >
          <Plus className="size-4" aria-hidden="true" />
          <span className="hidden sm:inline">{localize('com_ui_new_chat')}</span>
        </Button>
        {permissions.canManage && <ShareProject project={project} />}
        {permissions.canManage && (
          <DropdownPopup
            portal={true}
            focusLoop={true}
            unmountOnHide={true}
            menuId={projectMenuId}
            isOpen={isProjectMenuOpen}
            setIsOpen={setIsProjectMenuOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={localize('com_ui_project_options')}
                className="aria-expanded:bg-surface-hover shrink-0"
                render={<Button type="button" variant="ghost" size="icon" />}
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </Ariakit.MenuButton>
            }
            items={[
              {
                label: localize('com_ui_delete_project_action'),
                icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
                onClick: () => setIsDeleteOpen(true),
                hideOnClick: false,
                ref: deleteMenuRef,
                render: (props) => <button {...props} />,
              },
            ]}
          />
        )}
      </WorkspaceActions>

      <ProjectDeleteDialog
        open={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
        project={project}
        triggerRef={deleteMenuRef}
      />
      {hasInstructions && (
        <ProjectInstructionsDialog
          open={isInstructionsOpen}
          onOpenChange={setIsInstructionsOpen}
          project={project}
          triggerRef={instructionsButtonRef}
        />
      )}

      {isSmallScreen ? (
        /** Panels need a bounded height to resize against, which a stacked phone
         *  layout cannot give them; scroll the column instead. */
        <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto">
          {detailsHeader}
          {hasInstructions && <div className="h-72 shrink-0">{instructionsSection}</div>}
          {filesSection != null && <div className="h-72 shrink-0">{filesSection}</div>}
          <div className="flex min-h-[26.25rem] flex-col">{chatsSection}</div>
        </div>
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          id="project-workspace"
          defaultLayout={workspaceLayout.defaultLayout}
          onLayoutChanged={workspaceLayout.onLayoutChanged}
          resizeTargetMinimumSize={RESIZE_TARGET_SIZE}
          className="min-h-0 flex-1"
          {...(reversed ? { dir: 'ltr' } : {})}
        >
          {reversed ? workspacePanels.reverse() : workspacePanels}
        </ResizablePanelGroup>
      )}
    </section>
  );
}
