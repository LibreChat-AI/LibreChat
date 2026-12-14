import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSetAtom } from 'jotai';
import { useDrop } from 'react-dnd';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { ChevronDown, Ellipsis, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import {
  Button,
  Skeleton,
  Spinner,
  TooltipAnchor,
  DropdownPopup,
  NewChatIcon,
  buttonVariants,
} from '@librechat/client';
import type { TChatProject, TConversation } from 'librechat-data-provider';
import type { MouseEvent, RefObject } from 'react';
import type { ConversationDragItem } from './dnd';
import type { MenuItemProps } from '~/common';
import {
  CONVERSATION_DRAG_TYPE,
  markExternalHover,
  useAssignDroppedConversation,
  useEffectiveProjectId,
} from './dnd';
import {
  useProjectsInfiniteQuery,
  useActiveJobs,
  useConversationsInfiniteQuery,
} from '~/data-provider';
import { PROJECTS_PATH, projectIdFromPath, projectPath } from '~/components/Projects/links';
import { useLocalize, useLocalStorage, useNewConvo, useProjectsAccess } from '~/hooks';
import ProjectSettingsDialog from '~/components/Projects/ProjectSettingsDialog';
import ProjectCreateDialog from '~/components/Projects/ProjectCreateDialog';
import ProjectDeleteDialog from '~/components/Projects/ProjectDeleteDialog';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import { getProjectErrorStatus } from '~/components/Projects/format';
import { clearMessagesCache, cn, rowActionClasses } from '~/utils';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { ProjectIcon } from '~/components/Projects/icon';
import { getSessionPrincipal } from '~/utils/session';
import { withBasePath } from '~/utils/redirect';
import { Collapse } from '~/components/ui';
import Convo from './Convo';
import store from '~/store';

const INLINE_CHAT_LIMIT = 8;
/** Maximum recent project rows shown inline in the sidebar; remaining projects open in the projects page. */
const SIDEBAR_PROJECTS_LIMIT = 5;
const PROJECTS_HINT_KEY = 'projectsSectionHint';

type ProjectsHint = {
  principal: string;
  count: number;
  hasMore: boolean;
};

type SidebarProjectDialog = {
  kind: 'edit' | 'delete';
  project: TChatProject;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  menuTriggerRef?: RefObject<HTMLButtonElement>;
  closeMenu: () => void;
};

function readProjectsHint(
  principal: string | undefined,
): { count: number; hasMore: boolean } | null {
  if (!principal || typeof localStorage === 'undefined') {
    return null;
  }
  try {
    const raw = localStorage.getItem(PROJECTS_HINT_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<ProjectsHint>;
    if (parsed.principal !== principal || typeof parsed.count !== 'number') {
      return null;
    }
    return {
      count: Math.max(0, Math.min(SIDEBAR_PROJECTS_LIMIT, Math.floor(parsed.count))),
      hasMore: parsed.hasMore === true,
    };
  } catch {
    return null;
  }
}

function writeProjectsHint(principal: string | undefined, count: number, hasMore: boolean): void {
  if (!principal || typeof localStorage === 'undefined') {
    return;
  }
  try {
    const payload: ProjectsHint = {
      principal,
      count: Math.max(0, Math.min(SIDEBAR_PROJECTS_LIMIT, Math.floor(count))),
      hasMore,
    };
    localStorage.setItem(PROJECTS_HINT_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}

const ProjectRowSkeleton = () => (
  <li className="flex h-9 w-full list-none items-center gap-2 px-1.5" aria-hidden="true">
    <Skeleton className="h-4 w-4 shrink-0 rounded-sm" />
    <Skeleton className="h-3.5 w-28" />
  </li>
);

/** `cn` is what resolves the base utilities this variant overrides. */
const iconButtonClassName = cn(
  buttonVariants({ variant: 'section-action', size: 'icon-xs' }),
  'shrink-0 no-touch:opacity-0 no-touch:group-hover/section:opacity-100 no-touch:group-focus-within/section:opacity-100',
);

const noop = () => {};

type ProjectChatsInlineProps = {
  projectId: string;
  conversationCount?: number;
  expanded: boolean;
  toggleNav: (afterSlide?: () => void) => void;
  onShowAll: () => void;
};

/** Mirrors a Convo row (h-9, endpoint dot, title) so the swap from skeletons to
 *  rows doesn't shift height, and an opening project reads as loading its chats
 *  rather than as an empty strip with a lone spinner. */
const ProjectChatSkeleton = () => (
  <div className="flex h-9 w-full items-center gap-2 px-1.5" aria-hidden="true">
    <Skeleton className="h-5 w-5 shrink-0 rounded-full" />
    <Skeleton className="h-3.5 w-24" />
  </div>
);

const ProjectChatsInline = memo(function ProjectChatsInline({
  projectId,
  conversationCount,
  expanded,
  toggleNav,
  onShowAll,
}: ProjectChatsInlineProps) {
  const localize = useLocalize();
  const { data: activeJobsData } = useActiveJobs();
  const activeJobIds = useMemo(
    () => new Set(activeJobsData?.activeJobIds ?? []),
    [activeJobsData?.activeJobIds],
  );
  /** Collapse keeps its children mounted, so without this every project row in
   *  the sidebar would fetch its chats on load whether or not it is open. */
  const { data, isLoading, isError, refetch } = useConversationsInfiniteQuery(
    { projectId, sortBy: 'updatedAt', sortDirection: 'desc' },
    { staleTime: 30000, cacheTime: 300000, enabled: expanded },
  );

  const conversations = useMemo<TConversation[]>(
    () =>
      (data?.pages.flatMap((page) => page.conversations) ?? []).filter(Boolean) as TConversation[],
    [data?.pages],
  );
  const hasMore =
    conversations.length > INLINE_CHAT_LIMIT ||
    (data?.pages[data.pages.length - 1]?.nextCursor ?? null) != null;
  const visible = conversations.slice(0, INLINE_CHAT_LIMIT);

  /** A disabled query still reports `isLoading`: a project never opened would
   *  pulse skeletons out of sight, and has no answer to call empty either. */
  if (!expanded && data == null) {
    return null;
  }

  if (isLoading && conversations.length === 0) {
    const skeletonRows =
      typeof conversationCount === 'number' ? Math.max(0, Math.min(3, conversationCount)) : 3;
    return (
      <div data-testid={`project-chats-loading-${projectId}`} aria-busy="true">
        <span className="sr-only">{localize('com_ui_loading')}</span>
        {skeletonRows === 0 ? (
          <div className="flex h-7 w-full items-center ps-2" aria-hidden="true">
            <Skeleton className="h-3 w-20" />
          </div>
        ) : (
          Array.from({ length: skeletonRows }, (_, index) => <ProjectChatSkeleton key={index} />)
        )}
      </div>
    );
  }

  /** Chats scopes itself to chats outside any project, so a project whose own list failed
   *  says so and offers a retry rather than reading as empty. */
  if (isError && conversations.length === 0) {
    return (
      <div
        className="text-text-secondary flex items-center gap-1 py-1.5 ps-2 text-xs"
        data-testid={`project-chats-error-${projectId}`}
        role="alert"
      >
        <span>{localize('com_ui_chats_load_error')}</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }

  if (conversations.length === 0) {
    return (
      <div className="text-text-secondary py-1.5 ps-2 text-xs">
        {localize('com_ui_no_project_chats')}
      </div>
    );
  }

  return (
    <div data-testid={`project-chats-${projectId}`}>
      {visible.map((convo) => (
        <Convo
          key={convo.conversationId}
          conversation={convo}
          retainView={noop}
          toggleNav={toggleNav}
          isGenerating={activeJobIds.has(convo.conversationId ?? '')}
          draggable
        />
      ))}
      {hasMore && (
        <Button
          type="button"
          variant="quiet"
          size="sm"
          onClick={onShowAll}
          className="ms-1 mt-0.5 h-auto rounded-md px-2 py-1 text-xs font-medium"
        >
          {localize('com_ui_show_all')}
        </Button>
      )}
    </div>
  );
});

ProjectChatsInline.displayName = 'ProjectChatsInline';

type ProjectItemProps = {
  project: TChatProject;
  toggleNav: (afterSlide?: () => void) => void;
  defaultExpanded: boolean;
  isActive: boolean;
  onEdit: (
    project: TChatProject,
    triggerRef: RefObject<HTMLButtonElement>,
    closeMenu: () => void,
    menuTriggerRef?: RefObject<HTMLButtonElement>,
  ) => void;
  onDelete: (
    project: TChatProject,
    triggerRef: RefObject<HTMLButtonElement>,
    closeMenu: () => void,
    menuTriggerRef?: RefObject<HTMLButtonElement>,
  ) => void;
};

const ProjectItem = memo(
  function ProjectItem({
    project,
    toggleNav,
    defaultExpanded,
    isActive,
    onEdit,
    onDelete,
  }: ProjectItemProps) {
    const localize = useLocalize();
    const navigate = useNavigate();
    const askBeforeLeaving = useAskBeforeLeaving();
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    const queryClient = useQueryClient();
    const { newConversation } = useNewConvo();
    const run = useSetAtom(runPlaygroundAction);
    const conversationId = useRecoilValue(store.conversationIdByIndex(0));
    const menuId = useId();
    const [expanded, setExpanded] = useState(defaultExpanded);
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    const closeMenu = useCallback(() => setIsMenuOpen(false), []);
    /**
     * One-way: true once the pointer or focus has reached the row, or its menu was asked for.
     * Until then the row draws a plain button in place of the menu's trigger, because Ariakit's
     * trigger is a hovercard anchor that listens on the document from the moment it mounts, so
     * every listed project would otherwise add a listener to every page.
     */
    const [reached, setReached] = useState(false);
    const placeholder = useRef<HTMLButtonElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    /**
     * What the placeholder was asked to do, replayed on the trigger once it mounts so Ariakit opens
     * the menu the way it would have: a click with its own `detail`, or an arrow key reaching the
     * placeholder by keyboard (Shift+Tab lands on it first), which Ariakit reads by placement.
     */
    const handoff = useRef<{ click: number } | { key: string } | null>(null);
    useLayoutEffect(() => {
      const next = handoff.current;
      const button = trigger.current;
      if (next == null || button == null) {
        return;
      }
      handoff.current = null;
      if ('click' in next) {
        button.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, detail: next.click }),
        );
        return;
      }
      button.focus();
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: next.key, bubbles: true, cancelable: true }),
      );
    }, [reached]);
    const editMenuRef = useRef<HTMLButtonElement>(null);
    const deleteMenuRef = useRef<HTMLButtonElement>(null);
    const projectChatPath = `/c/${Constants.NEW_CONVO}?projectId=${encodeURIComponent(project._id)}`;

    /* The whole item, header plus its expanded chats, is the drop target for
     * filing a dragged conversation into this project; the project's own chats
     * read as already-filed and are rejected. The highlight lands on the header
     * row so the affordance reads as the project, not the row under it. */
    const assignDropped = useAssignDroppedConversation();
    const effectiveProjectId = useEffectiveProjectId();
    const projectRowRef = useRef<HTMLLIElement>(null);
    const [{ isDropOver, canDrop }, dropRef] = useDrop<
      ConversationDragItem,
      unknown,
      { isDropOver: boolean; canDrop: boolean }
    >({
      accept: CONVERSATION_DRAG_TYPE,
      canDrop: (item) => effectiveProjectId(item) !== project._id,
      /* Reported even when the drop is refused: a pinned row dragged onto the
       * project it already belongs to still left the pinned list, and the rows
       * it crossed must not be saved in their shifted order. */
      hover: () => markExternalHover(),
      /* The drop result is what the pinned list reads to tell a reorder from a
       * filing action, so this hands back nothing rather than the assignment's
       * promise. */
      drop: (item) => {
        void assignDropped(item, project._id);
      },
      collect: (monitor) => ({ isDropOver: monitor.isOver(), canDrop: monitor.canDrop() }),
    });
    dropRef(projectRowRef);

    const openProject = useCallback(() => {
      askBeforeLeaving(() => {
        navigate(projectPath(project._id));
        toggleNav();
      });
    }, [askBeforeLeaving, navigate, project._id, toggleNav]);

    const startChat = useCallback(
      (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
          return;
        }
        event.preventDefault();
        askBeforeLeaving(() =>
          run(() => {
            clearMessagesCache(queryClient, conversationId);
            queryClient.invalidateQueries([QueryKeys.messages]);
            /** `navigate()` defers search-param updates; ChatRoute then sees a
             *  project-scoped draft against an unscoped `/c/new` and wipes it.
             *  Commit `?projectId` in the same turn, the same way the landing chip does. */
            if (location.pathname === `/c/${Constants.NEW_CONVO}`) {
              const nextParams = new URLSearchParams(searchParams);
              nextParams.set('projectId', project._id);
              setSearchParams(nextParams, { replace: true, flushSync: true });
            } else {
              navigate(projectChatPath);
            }
            newConversation({ template: { chatProjectId: project._id } });
            toggleNav();
          }),
        );
      },
      [
        askBeforeLeaving,
        run,
        conversationId,
        location.pathname,
        navigate,
        newConversation,
        project._id,
        projectChatPath,
        queryClient,
        searchParams,
        setSearchParams,
        toggleNav,
      ],
    );

    const menuItems = useMemo<MenuItemProps[]>(
      () => [
        {
          id: `${menuId}-open`,
          label: localize('com_ui_open'),
          icon: <ProjectIcon className="text-text-secondary size-4" aria-hidden="true" />,
          onClick: openProject,
        },
        {
          id: `${menuId}-rename`,
          label: localize('com_ui_edit'),
          icon: <Pencil className="text-text-secondary size-4" aria-hidden="true" />,
          onClick: () => onEdit(project, editMenuRef, closeMenu, trigger),
          hideOnClick: false,
          ref: editMenuRef,
          render: (props) => <button {...props} />,
        },
        {
          id: `${menuId}-delete`,
          label: localize('com_ui_delete'),
          icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
          onClick: () => onDelete(project, deleteMenuRef, closeMenu, trigger),
          hideOnClick: false,
          ref: deleteMenuRef,
          render: (props) => <button {...props} />,
        },
      ],
      [closeMenu, localize, menuId, onDelete, onEdit, openProject, project],
    );

    return (
      <li className="max-w-full min-w-0 list-none" ref={projectRowRef}>
        <div
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') {
              setReached(true);
            }
          }}
          onFocus={(event) => {
            /* A tap focuses the placeholder before its click: swapping it then would lose the click. */
            if (!placeholder.current?.contains(event.target)) {
              setReached(true);
            }
          }}
          className={cn(
            'group text-text-primary relative flex h-9 max-w-full min-w-0 items-center rounded-lg text-sm',
            isActive || isMenuOpen || (isDropOver && canDrop)
              ? 'bg-surface-nav-selected'
              : 'hover:bg-surface-nav-hover',
            isDropOver && canDrop && 'ring-border-medium ring-1 ring-inset',
          )}
        >
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            aria-label={project.name}
            className="focus-visible:ring-text-primary flex w-full max-w-full min-w-0 flex-1 items-center gap-2 rounded-lg py-1.5 ps-1.5 pe-16 text-start outline-hidden focus-visible:ring-2 focus-visible:ring-inset"
          >
            <span className="text-text-secondary size-4 shrink-0" aria-hidden="true">
              <SidebarIcon icon={ProjectIcon} className="size-4" />
            </span>
            <span className="max-w-full min-w-0 truncate wrap-anywhere">{project.name}</span>
          </button>
          <div
            /* The 4px between the two controls, and from the row's trailing edge,
               that a pinned chat keeps between its unpin badge and its overflow
               menu. Each control reveals itself. */
            className="absolute inset-e-1 top-1/2 flex -translate-y-1/2 items-center gap-1"
          >
            {reached ? (
              <DropdownPopup
                data-icon-motion="off"
                portal={true}
                focusLoop={true}
                unmountOnHide={true}
                menuId={menuId}
                isOpen={isMenuOpen}
                setIsOpen={setIsMenuOpen}
                className="z-[125]"
                minWidth="11rem"
                iconClassName="me-2 text-text-secondary"
                trigger={
                  <Ariakit.MenuButton
                    ref={trigger}
                    aria-label={localize('com_ui_more_options')}
                    className={rowActionClasses({ open: isMenuOpen })}
                  >
                    <Ellipsis className="h-4 w-4" aria-hidden="true" />
                  </Ariakit.MenuButton>
                }
                items={menuItems}
              />
            ) : (
              /* Touch has no hover, and keyboard focus can land here first: hand what it is asked to the trigger. */
              <button
                ref={placeholder}
                type="button"
                aria-label={localize('com_ui_more_options')}
                aria-haspopup="menu"
                aria-expanded={false}
                className={rowActionClasses()}
                onClick={(event) => {
                  handoff.current = { click: event.detail };
                  setReached(true);
                }}
                onKeyDown={(event) => {
                  if (!event.key.startsWith('Arrow')) {
                    return;
                  }
                  event.preventDefault();
                  handoff.current = { key: event.key };
                  setReached(true);
                }}
              >
                <Ellipsis className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <TooltipAnchor
              description={localize('com_ui_new_chat_in_project', { name: project.name })}
              render={
                <a
                  href={withBasePath(projectChatPath)}
                  aria-label={localize('com_ui_new_chat_in_project', { name: project.name })}
                  className={rowActionClasses({ visible: isMenuOpen })}
                  onClick={startChat}
                >
                  <span className="text-text-primary flex" aria-hidden="true">
                    <SidebarIcon icon={NewChatIcon} className="h-4 w-4" enabled={false} />
                  </span>
                </a>
              }
            />
          </div>
        </div>
        <Collapse open={expanded}>
          <div className="ps-2 pt-1">
            <ProjectChatsInline
              projectId={project._id}
              conversationCount={project.conversationCount}
              expanded={expanded}
              toggleNav={toggleNav}
              onShowAll={openProject}
            />
          </div>
        </Collapse>
      </li>
    );
  },
  (prevProps, nextProps) =>
    prevProps.project._id === nextProps.project._id &&
    prevProps.project.name === nextProps.project.name &&
    prevProps.project.description === nextProps.project.description &&
    prevProps.project.conversationCount === nextProps.project.conversationCount &&
    prevProps.project.updatedAt === nextProps.project.updatedAt &&
    prevProps.defaultExpanded === nextProps.defaultExpanded &&
    prevProps.isActive === nextProps.isActive &&
    prevProps.toggleNav === nextProps.toggleNav &&
    prevProps.onEdit === nextProps.onEdit &&
    prevProps.onDelete === nextProps.onDelete,
);

ProjectItem.displayName = 'ProjectItem';

interface ProjectsSectionProps {
  toggleNav: (afterSlide?: () => void) => void;
  isAuthenticated: boolean;
}

const ProjectsSection = ({ toggleNav, isAuthenticated }: ProjectsSectionProps) => {
  const localize = useLocalize();
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const location = useLocation();
  const [isExpanded, setIsExpanded] = useLocalStorage('projectsSectionExpanded', true);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [dialog, setDialog] = useState<SidebarProjectDialog | null>(null);
  const dialogRef = useRef<SidebarProjectDialog | null>(null);
  dialogRef.current = dialog;
  const sectionToggleRef = useRef<HTMLButtonElement>(null);
  const focusRestoreRef = useRef<{ timeout?: ReturnType<typeof setTimeout>; frame?: number }>({});
  const cancelFocusRestore = useCallback(() => {
    if (focusRestoreRef.current.timeout !== undefined) {
      clearTimeout(focusRestoreRef.current.timeout);
      focusRestoreRef.current.timeout = undefined;
    }
    if (focusRestoreRef.current.frame !== undefined) {
      cancelAnimationFrame(focusRestoreRef.current.frame);
      focusRestoreRef.current.frame = undefined;
    }
  }, []);
  useEffect(() => cancelFocusRestore, [cancelFocusRestore]);
  const { canCreate } = useProjectsAccess();
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const conversationProjectId = conversation?.chatProjectId ?? null;
  /** A project workspace route wins so a leftover conversation scope cannot
   *  highlight a second row at the same time. */
  const routeProjectId = projectIdFromPath(location.pathname);
  const highlightedProjectId = routeProjectId ?? conversationProjectId;

  const { data, error, isError, isFetching, isLoading, refetch } = useProjectsInfiniteQuery(
    { sortBy: 'lastConversationAt', sortDirection: 'desc', limit: 25 },
    { enabled: isAuthenticated, staleTime: 30000, cacheTime: 300000 },
  );

  const projects = useMemo(() => {
    const pages = data?.pages;
    if (!pages?.length) {
      return [];
    }
    const seen = new Set<string>();
    const list: TChatProject[] = [];
    for (const page of pages) {
      for (const project of page.projects) {
        if (!seen.has(project._id)) {
          seen.add(project._id);
          list.push(project);
        }
      }
    }
    return list;
  }, [data?.pages]);

  /** Bounds rendered sidebar rows even when a large payload or multi-page cache lands,
   *  while keeping the active project visible if it is in the loaded list. */
  const visibleProjects = useMemo(() => {
    if (projects.length <= SIDEBAR_PROJECTS_LIMIT) {
      return projects;
    }
    const head = projects.slice(0, SIDEBAR_PROJECTS_LIMIT);
    if (
      highlightedProjectId == null ||
      head.some((project) => project._id === highlightedProjectId)
    ) {
      return head;
    }
    const activeProject = projects.find((project) => project._id === highlightedProjectId);
    return activeProject ? [...head, activeProject] : head;
  }, [highlightedProjectId, projects]);

  const hasNextServerPage = (data?.pages[data.pages.length - 1]?.nextCursor ?? null) != null;
  const hasMore = projects.length > visibleProjects.length || hasNextServerPage;

  const sessionPrincipal = isAuthenticated ? getSessionPrincipal() : undefined;
  const cachedHint = useMemo(() => readProjectsHint(sessionPrincipal), [sessionPrincipal]);

  useEffect(() => {
    if (!isAuthenticated || isLoading || isError || data == null) {
      return;
    }
    writeProjectsHint(sessionPrincipal, visibleProjects.length, hasMore);
  }, [
    data,
    hasMore,
    isAuthenticated,
    isError,
    isLoading,
    sessionPrincipal,
    visibleProjects.length,
  ]);

  const openProjects = useCallback(() => {
    askBeforeLeaving(() => {
      navigate(PROJECTS_PATH);
      toggleNav();
    });
  }, [askBeforeLeaving, navigate, toggleNav]);

  const openEditDialog = useCallback(
    (
      project: TChatProject,
      triggerRef: RefObject<HTMLButtonElement>,
      closeMenu: () => void,
      menuTriggerRef?: RefObject<HTMLButtonElement>,
    ) => {
      cancelFocusRestore();
      setDialog({ kind: 'edit', project, open: true, triggerRef, menuTriggerRef, closeMenu });
    },
    [cancelFocusRestore],
  );

  const openDeleteDialog = useCallback(
    (
      project: TChatProject,
      triggerRef: RefObject<HTMLButtonElement>,
      closeMenu: () => void,
      menuTriggerRef?: RefObject<HTMLButtonElement>,
    ) => {
      cancelFocusRestore();
      setDialog({ kind: 'delete', project, open: true, triggerRef, menuTriggerRef, closeMenu });
    },
    [cancelFocusRestore],
  );

  const handleDialogOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        return;
      }
      const current = dialogRef.current;
      setDialog((prev) => (prev ? { ...prev, open: false } : null));
      current?.closeMenu();
      cancelFocusRestore();
      /** `OGDialog` focuses `triggerRef` (the menu item) in a 0ms timer, while `closeMenu()`
       *  unmounts the menu; restore focus to the row's menu button once both have settled. */
      focusRestoreRef.current.timeout = setTimeout(() => {
        focusRestoreRef.current.timeout = undefined;
        focusRestoreRef.current.frame = requestAnimationFrame(() => {
          focusRestoreRef.current.frame = undefined;
          const active = document.activeElement;
          const shouldRestore =
            active == null ||
            active === document.body ||
            !active.isConnected ||
            active === current?.triggerRef?.current;
          if (!shouldRestore) {
            return;
          }
          if (current?.menuTriggerRef?.current?.isConnected) {
            current.menuTriggerRef.current.focus();
          } else {
            sectionToggleRef.current?.focus();
          }
        });
      }, 0);
    },
    [cancelFocusRestore],
  );

  const activeDialogProject = useMemo(
    () =>
      dialog ? (projects.find((item) => item._id === dialog.project._id) ?? dialog.project) : null,
    [dialog, projects],
  );

  const renderProjectsBody = () => {
    if (isLoading && projects.length === 0) {
      if (cachedHint != null && cachedHint.count > 0) {
        return (
          <div data-testid="projects-section-loading" role="status" aria-busy="true">
            <span className="sr-only">{localize('com_ui_loading')}</span>
            <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-hidden="true">
              {Array.from({ length: cachedHint.count }, (_, index) => (
                <ProjectRowSkeleton key={index} />
              ))}
              {cachedHint.hasMore ? (
                <li className="h-theme-button-xs flex w-full list-none items-center px-1.5">
                  <Skeleton className="h-3 w-20" />
                </li>
              ) : null}
            </ul>
          </div>
        );
      }
      return (
        <div
          className="h-theme-button-sm flex items-center justify-start ps-2"
          role="status"
          aria-label={localize('com_ui_loading')}
        >
          <Spinner tone="secondary" className="h-4 w-4" />
        </div>
      );
    }

    if (isError && projects.length === 0) {
      const errorStatus = getProjectErrorStatus(error);
      return (
        <div
          className="text-text-secondary min-h-theme-button-sm flex flex-wrap items-center gap-1 ps-2 text-xs"
          data-testid="projects-section-error"
          role="alert"
        >
          <span>
            {errorStatus === 403
              ? localize('com_ui_projects_permission_error')
              : localize('com_ui_projects_load_error')}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isFetching}
            onClick={() => void refetch?.()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      );
    }

    if (projects.length === 0 && !canCreate) {
      return (
        <p className="text-text-secondary min-h-theme-button-sm flex items-center ps-2 text-sm">
          {localize('com_ui_no_projects')}
        </p>
      );
    }

    if (projects.length === 0) {
      return (
        /* `section-action` owns the quiet-secondary-until-hovered treatment these
         *  entries share with the section's other controls; only the row shape is
         *  the caller's. */
        <Button
          type="button"
          variant="section-action"
          size="sm"
          onClick={() => setIsCreateOpen(true)}
          className="flex w-full justify-start"
        >
          <SidebarIcon icon={FolderPlus} className="h-4 w-4 shrink-0" />
          <span className="truncate">{localize('com_ui_new_project')}</span>
        </Button>
      );
    }

    return (
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {visibleProjects.map((project) => (
          <ProjectItem
            key={project._id}
            project={project}
            toggleNav={toggleNav}
            defaultExpanded={project._id === highlightedProjectId}
            isActive={project._id === highlightedProjectId}
            onEdit={openEditDialog}
            onDelete={openDeleteDialog}
          />
        ))}
        {hasMore && (
          <li className="list-none">
            <Button
              type="button"
              variant="section-action"
              size="xs"
              onClick={openProjects}
              className="flex w-full justify-start"
            >
              {localize('com_ui_all_projects')}
            </Button>
          </li>
        )}
      </ul>
    );
  };

  if (!isAuthenticated) {
    return null;
  }

  return (
    <div className="group/section flex flex-col px-3 pt-3 text-sm">
      <div className="flex h-8 w-full items-center pe-1">
        <button
          ref={sectionToggleRef}
          type="button"
          onClick={() => setIsExpanded(!isExpanded)}
          className={cn(buttonVariants({ variant: 'section-header' }), 'group min-w-0 flex-1')}
          aria-expanded={isExpanded}
        >
          <span className="truncate select-none">{localize('com_ui_projects')}</span>
          {/* The reveal and the turn sit on a wrapper: the icon owns its own motion. */}
          <span
            aria-hidden="true"
            className={cn(
              'no-touch:opacity-0 no-touch:group-hover/section:opacity-100 no-touch:group-focus-within/section:opacity-100 flex shrink-0 transition-transform duration-200 motion-reduce:transition-none',
              isExpanded ? '' : '-rotate-90 rtl:rotate-90',
            )}
          >
            <SidebarIcon icon={ChevronDown} className="h-3 w-3" />
          </span>
        </button>
        <TooltipAnchor
          description={localize('com_ui_all_projects')}
          render={
            <button
              type="button"
              aria-label={localize('com_ui_all_projects')}
              className={iconButtonClassName}
              onClick={openProjects}
            >
              <SidebarIcon icon={ProjectIcon} className="size-4" />
            </button>
          }
        />
      </div>

      <Collapse open={isExpanded}>
        {/* No scroll pane of its own: the sidebar scrolls as one surface. */}
        <div className="pt-0.5">{renderProjectsBody()}</div>
      </Collapse>

      {dialog?.kind === 'edit' && activeDialogProject != null && (
        <ProjectSettingsDialog
          open={dialog.open}
          onOpenChange={handleDialogOpenChange}
          project={activeDialogProject}
          triggerRef={dialog.triggerRef}
        />
      )}

      {dialog?.kind === 'delete' && activeDialogProject != null && (
        <ProjectDeleteDialog
          open={dialog.open}
          onOpenChange={handleDialogOpenChange}
          project={activeDialogProject}
          triggerRef={dialog.triggerRef}
        />
      )}

      {canCreate && (
        <ProjectCreateDialog
          open={isCreateOpen}
          onOpenChange={setIsCreateOpen}
          onCreated={(project) =>
            askBeforeLeaving(() => {
              navigate(projectPath(project._id));
              toggleNav();
            })
          }
        />
      )}
    </div>
  );
};

ProjectsSection.displayName = 'ProjectsSection';

export default memo(ProjectsSection);
