import { useEffect, useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { MAX_ADDITIONAL_CODE_WORKSPACES } from 'librechat-data-provider';
import {
  cn,
  Button,
  IconButton,
  InfoHoverCard,
  TooltipAnchor,
  disabledFillClasses,
  usePopoverZIndex,
  useDialogDepth,
  useHeldEscape,
  useMenuEscape,
} from '@librechat/client';
import {
  Check,
  Folder,
  FolderX,
  GitFork,
  GitBranch,
  FolderSync,
  RefreshCw,
  FolderCog,
  Laptop,
  MonitorOff,
  FolderPlus,
  FolderMinus,
  FolderGit2,
  ChevronDown,
  WandSparkles,
  GitBranchPlus,
} from 'lucide-react';
import type { TConversation, CodeWorkspaceSelection } from 'librechat-data-provider';
import type { Dispatch, SetStateAction } from 'react';
import type { LucideIcon } from 'lucide-react';
import type {
  MoveDraft,
  MoveRequest,
  CheckoutChoice,
  WorkspaceLocalize,
  WorkspaceMachineQuery,
  CodeWorkspaceMenuWorkspace,
} from './places';
import type { CodeWorkspaceEnvironmentResult } from '../../core';
import {
  stateLabels,
  sessionNames,
  repeatedNames,
  resolveGitContext,
  chosenWorkspaceId,
  describeTransition,
  reconcileSelection,
  resolveTriggerState,
  isMachineStatusReady,
  stageTransitionChoice,
  resolveTransitionPlan,
  buildCheckoutSelection,
  buildTransitionRequest,
  resolveWorkspaceSummary,
  nextAttachedConversation,
  resolveMachineCandidates,
  canDetachSessionWorkspace,
  buildAdditionalWorkspaceToggle,
  nextWithoutAttachedConversation,
  resolveAdditionalWorkspaceOptions,
  availableEnvironmentCheckoutChoices,
} from './places';
import { isDeniedError } from '../../react/retry';
import { composerChipClasses } from './chip';
import More from './More';

export type { WorkspaceLocalize, WorkspaceMachineQuery, CodeWorkspaceMenuWorkspace };

export type CodeWorkspaceMenuProps = {
  setConversation: Dispatch<SetStateAction<TConversation | null>>;
  workspace: CodeWorkspaceMenuWorkspace;
  session?: CodeWorkspaceSelection[];
  /** Keeps the labelled trigger button in forms such as agent events. */
  named?: boolean;
  header?: boolean;
  factsOnly?: boolean;
  discover?: () => unknown;
  /** A running chat may show its saved decision while edits remain disabled. */
  inspectOnly?: boolean;
  disabled: boolean;
  localize: WorkspaceLocalize;
  showToast: (toast: { message: string; status: 'error' }) => void;
  refresh: () => unknown;
  isRefreshing: boolean;
  movePending: boolean;
  reconcilePending: boolean;
  applyMove: (
    request: MoveRequest,
    handlers: { onSuccess?: () => void; onError?: (error: unknown) => void },
  ) => void;
  reconcile: (request: {
    conversationId: string;
    attempted: Pick<TConversation, 'codeEnvironmentMode' | 'codeWorkspaces'>;
  }) => void;
  /** Each alternative observes its status while the menu is open. */
  useMachineStatus: (id: string | null, enabled: boolean) => WorkspaceMachineQuery;
  /** A failed move's message, already safe to show. */
  moveErrorMessage: (error: unknown) => string;
};

/** `auto` leaves the checkout to the worker's policy, so it is a choice the reader can return to. */
const checkoutModes: {
  value: CheckoutChoice;
  icon: LucideIcon;
  label: string;
  info: string;
  chip: string;
}[] = [
  {
    value: 'isolated',
    icon: GitBranchPlus,
    label: 'com_ui_code_checkout_isolated',
    info: 'com_ui_code_checkout_isolated_info',
    chip: 'com_ui_code_worktree',
  },
  {
    value: 'source',
    icon: FolderGit2,
    label: 'com_ui_code_checkout_source',
    info: 'com_ui_code_checkout_source_info',
    chip: 'com_ui_code_checkout_source',
  },
  {
    value: 'auto',
    icon: WandSparkles,
    label: 'com_ui_code_checkout_automatic',
    info: 'com_ui_code_checkout_automatic_info',
    chip: 'com_ui_code_checkout_automatic_chip',
  },
];

/** A machine's name, with its id beside it when another machine reads the same. The id keeps
 *  its width up to the whole row and the name truncates first, so a long name never hides it. */
function MachineName({
  machine,
  showId,
  truncate = false,
}: {
  machine: { id: string; name?: string };
  showId: boolean;
  /** Lets the name shrink even when no id follows it. */
  truncate?: boolean;
}) {
  return (
    <>
      <span className={truncate || showId ? 'min-w-0 truncate' : 'shrink-0'}>
        {machine.name ?? machine.id}
      </span>
      {/* The space keeps the name and id apart in the accessible name. */}
      {showId && (
        <>
          {' '}
          <span className="text-text-tertiary max-w-full shrink-0 truncate font-normal">
            {machine.id}
          </span>
        </>
      )}
    </>
  );
}

type FolderProps = {
  target: CodeWorkspaceEnvironmentResult;
  localize: WorkspaceLocalize;
  selected?: string;
  checkout?: CodeWorkspaceSelection['checkout'];
  showId: boolean;
  disabled: boolean;
  onSelect: (selection: CodeWorkspaceSelection, inheritCheckout?: boolean) => void;
  draft?: boolean;
  single?: boolean;
  locked?: boolean;
};

function Folders(props: FolderProps) {
  const { target, localize, selected, showId, disabled, onSelect, draft, single, locked } = props;
  const { environment, workspaces, requiredBy, state } = target;
  const { chipMenuHeadingClasses: heading, chipMenuItemClasses: item } = composerChipClasses();
  const duplicates = repeatedNames(workspaces.map((w) => w.name ?? w.id));
  const owners = requiredBy?.map((agent) => agent.name || agent.id).join(', ');
  return (
    <Ariakit.MenuGroup className="shrink-0" data-code-environment-id={environment.id}>
      <Ariakit.MenuGroupLabel
        data-testid="code-machine-status"
        className={cn(heading, 'flex min-h-8 items-center gap-1.5 py-0')}
      >
        <MachineName machine={environment} showId={showId} truncate />
        {owners && !single && <span className="min-w-0 truncate font-normal">{owners}</span>}
        {state === 'choose' && draft && !single && (
          <span className="text-status-warning ms-auto shrink-0 font-normal">
            {localize('com_ui_code_choose_folder')}
          </span>
        )}
        {state === 'unavailable' && (
          <span className="text-text-secondary ms-auto">{localize('com_ui_code_offline')}</span>
        )}
      </Ariakit.MenuGroupLabel>
      {workspaces.length === 0 && (
        <p className="text-text-secondary px-2.5 py-1.5 text-sm">
          {localize((draft && stateLabels[state]) || 'com_ui_code_workspace_unavailable')}
        </p>
      )}
      {workspaces.map((folder) => {
        const checked = folder.id === selected;
        if (locked && !checked && !target.selected?.additionalWorkspaceIds?.includes(folder.id))
          return null;
        const source = [
          duplicates.has(folder.name ?? folder.id) ? folder.id : null,
          !folder.environment?.ref ? folder.environment?.repo : null,
          folder.environment?.ref,
        ]
          .filter(Boolean)
          .join(' / ');
        const contents = (
          <>
            <Folder className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-sm">{folder.name ?? folder.id}</span>
            {folder.environment?.ref && folder.environment.repo && (
              <span className="sr-only">{folder.environment.repo}</span>
            )}
            {source && (
              <span
                data-testid="code-branch"
                className="text-text-secondary max-w-1/2 truncate text-xs"
              >
                {source}
              </span>
            )}
            {checked && <Check className="size-4 shrink-0" aria-hidden="true" />}
          </>
        );
        return locked ? (
          <div key={folder.id} className="flex items-center gap-2.5 px-2.5 py-1.5">
            {contents}
          </div>
        ) : (
          <Ariakit.MenuItemRadio
            key={folder.id}
            name={`codeWorkspace:${environment.id}`}
            value={folder.id}
            checked={checked}
            disabled={disabled}
            hideOnClick={!!draft}
            className={cn(item(checked), 'touch:min-h-11 text-start')}
            onChange={() => onSelect({ environmentId: environment.id, workspaceId: folder.id })}
          >
            {contents}
          </Ariakit.MenuItemRadio>
        );
      })}
      {(!single || !draft) && <Files {...props} />}
    </Ariakit.MenuGroup>
  );
}

function Files({
  target,
  localize,
  selected,
  checkout,
  disabled,
  onSelect,
  draft,
  single,
  locked,
}: FolderProps) {
  const { environment, workspaces } = target;
  const { chipMenuHeadingClasses: heading, chipMenuItemClasses: item } = composerChipClasses();
  const descriptor = workspaces.find((w) => w.id === selected);
  const git = descriptor && draft ? resolveGitContext(target, !!locked) : null;
  const editable = !locked && environment.configSchema?.workspaces?.allowCheckoutSelection === true;
  const choices =
    descriptor && editable ? availableEnvironmentCheckoutChoices(descriptor, !!draft) : [];
  const mode = checkout ?? (draft ? 'auto' : undefined);
  const current = checkoutModes.find((c) => c.value === mode);
  const options = checkoutModes.filter((c) => choices.includes(c.value));
  const report = !!git && (git.supportsWorktree || git.checkout != null || editable);
  const choose = (value: CheckoutChoice) => {
    if (!descriptor || disabled || !editable) return;
    // A single machine retains the entire stored selection, including its agent owners.
    if (single && draft && target.selected) {
      onSelect(buildCheckoutSelection(target.selected, value), false);
      return;
    }
    const folder = { environmentId: environment.id, workspaceId: descriptor.id };
    if (value === 'auto') onSelect(folder, false);
    else onSelect({ ...folder, checkout: value });
  };
  return (
    <>
      {' '}
      {(report || options.length > 0) && (
        <div
          className="shrink-0"
          data-testid={single ? 'code-checkout' : undefined}
          aria-disabled={!editable || disabled}
          aria-label={
            current
              ? `${localize('com_ui_code_checkout_mode')}: ${localize(current.label)}`
              : undefined
          }
          role="group"
        >
          {options.length > 0 && (
            <div className={cn(heading, 'flex min-h-8 items-center justify-between py-0')}>
              {localize('com_ui_code_checkout_mode')}
              <InfoHoverCard
                label={localize('com_ui_more_info')}
                content={
                  <dl className="space-y-2">
                    {options.map((option) => (
                      <div key={option.value}>
                        <dt className="font-medium">{localize(option.label)}</dt>
                        <dd>{localize(option.info)}</dd>
                      </div>
                    ))}
                  </dl>
                }
              />
            </div>
          )}
          {current && !choices.includes(current.value) && (
            <p className="text-text-secondary px-2.5 py-1.5 text-sm">{localize(current.chip)}</p>
          )}
          {options.map(({ value, icon: ModeIcon, label }) => (
            <Ariakit.MenuItemRadio
              key={value}
              name={`codeCheckout:${environment.id}`}
              value={value}
              checked={mode === value}
              disabled={disabled}
              hideOnClick={!!draft}
              className={cn(item(mode === value), 'touch:min-h-11 text-start')}
              onChange={() => choose(value)}
            >
              <ModeIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-sm">{localize(label)}</span>
              {mode === value && <Check className="size-4 shrink-0" aria-hidden="true" />}
            </Ariakit.MenuItemRadio>
          ))}
        </div>
      )}
      {git?.showLinkedWorktrees && (
        <TooltipAnchor
          description={localize('com_ui_code_linked_worktrees_info')}
          render={
            <span className="text-text-secondary flex items-center gap-2 px-2.5 py-1.5 text-xs" />
          }
        >
          <GitFork className="size-4" aria-hidden="true" />
          {localize('com_ui_code_linked_worktrees')}
        </TooltipAnchor>
      )}
    </>
  );
}

function Alternative({
  machine,
  showId,
  disabled,
  localize,
  onSelect,
  useMachineStatus,
}: Pick<FolderProps, 'showId' | 'disabled' | 'localize' | 'onSelect'> & {
  machine: CodeWorkspaceEnvironmentResult['environment'];
  useMachineStatus: CodeWorkspaceMenuProps['useMachineStatus'];
}) {
  const query = useMachineStatus(machine.id, true);
  const denied = isDeniedError(query.error);
  if (isMachineStatusReady(machine, query.data)) {
    return (
      <Folders
        draft
        single
        showId={showId}
        disabled={disabled}
        localize={localize}
        onSelect={onSelect}
        target={{ environment: machine, state: 'choose', workspaces: query.data?.workspaces ?? [] }}
      />
    );
  }
  return (
    <Ariakit.MenuGroup className="shrink-0">
      <Ariakit.MenuGroupLabel
        className={cn(
          composerChipClasses().chipMenuHeadingClasses,
          'flex min-h-8 items-center gap-1.5 py-0',
        )}
      >
        <MachineName machine={machine} showId={showId} truncate />
        {!query.isLoading && !denied && (
          <span className="ms-auto font-normal">{localize('com_ui_code_offline')}</span>
        )}
      </Ariakit.MenuGroupLabel>
      {query.isLoading || denied ? (
        <p role="status" className="text-text-secondary px-2.5 py-1.5 text-sm">
          {localize(denied ? 'com_ui_code_workspace_unavailable' : 'com_ui_code_workspace_loading')}
        </p>
      ) : (
        <Retry
          busy={disabled || query.isFetching === true}
          label={localize('com_ui_code_workspace_unavailable')}
          run={query.refetch}
        />
      )}
    </Ariakit.MenuGroup>
  );
}

function Retry({
  busy,
  label,
  run,
  compact,
}: {
  busy: boolean;
  label: string;
  run: () => unknown;
  compact?: boolean;
}) {
  const [turning, setTurning] = useState(false);
  useEffect(() => {
    if (!turning) return;
    const timer = setTimeout(() => setTurning(false), 1000);
    return () => clearTimeout(timer);
  }, [turning]);
  return (
    <Ariakit.MenuItem
      disabled={busy || turning}
      aria-busy={busy || turning}
      hideOnClick={false}
      onClick={() => {
        setTurning(true);
        void run();
      }}
      className={cn(
        composerChipClasses().chipMenuItemClasses(),
        'touch:min-h-11',
        compact && 'touch:size-11 ms-auto size-8 shrink-0 justify-center p-0',
      )}
    >
      <RefreshCw
        className={cn('size-4', turning && 'animate-spin motion-reduce:animate-none')}
        aria-hidden="true"
      />
      <span className={compact ? 'sr-only' : 'text-sm'}>{label}</span>
    </Ariakit.MenuItem>
  );
}

function HeaderRetry({
  disabled,
  refreshing,
  label,
  run,
}: {
  disabled: boolean;
  refreshing: boolean;
  label: string;
  run: () => unknown;
}) {
  const [turning, setTurning] = useState(false);
  useEffect(() => {
    if (!turning) return;
    const timer = setTimeout(() => setTurning(false), 1000);
    return () => clearTimeout(timer);
  }, [turning]);
  const spinning = refreshing || turning;
  return (
    <TooltipAnchor
      description={label}
      render={
        <Button
          type="button"
          variant="header-action"
          size="icon"
          data-workspace-retry=""
          className="size-9 shrink-0 max-md:hidden"
          aria-label={label}
          disabled={disabled || spinning}
          aria-busy={spinning}
          onClick={() => {
            setTurning(true);
            void run();
          }}
        />
      }
    >
      <RefreshCw
        className={cn('size-4', spinning && 'animate-spin motion-reduce:animate-none')}
        aria-hidden="true"
      />
    </TooltipAnchor>
  );
}
function WorkspaceRequirements({
  id,
  requirements,
  visible = false,
}: {
  id: string;
  requirements: string[];
  visible?: boolean;
}) {
  if (requirements.length === 0) return null;
  return (
    <div
      id={id}
      role={visible ? undefined : 'status'}
      aria-live={visible ? undefined : 'polite'}
      className={visible ? 'text-text-secondary px-2.5 pb-2 text-xs' : 'sr-only'}
    >
      {requirements.map((requirement) => (
        <p key={requirement}>{requirement}</p>
      ))}
    </div>
  );
}

export default function CodeWorkspaceMenu({
  setConversation,
  workspace,
  session,
  named,
  header,
  factsOnly,
  inspectOnly,
  disabled: blocked,
  localize,
  showToast,
  refresh,
  discover = refresh,
  isRefreshing,
  movePending,
  reconcilePending,
  applyMove,
  reconcile,
  useMachineStatus,
  moveErrorMessage,
}: CodeWorkspaceMenuProps): JSX.Element | null {
  const disabled = blocked || inspectOnly === true;
  const requirementsId = useId();
  const zIndex = usePopoverZIndex();
  const {
    chipClasses,
    chipMenuClasses: menuClasses,
    chipMenuHeadingClasses: headingClasses,
    chipMenuItemClasses: menuItemClasses,
  } = composerChipClasses();
  const workspaceMenu = cn(menuClasses, 'text-text-primary w-72 shadow-md');
  const openDiscoveryRef = useRef({
    discover,
    disabled: disabled || movePending,
    isRefreshing,
  });
  openDiscoveryRef.current = {
    discover,
    disabled: disabled || movePending,
    isRefreshing,
  };
  const menuStore = Ariakit.useMenuStore({
    focusLoop: true,
    placement: header ? 'bottom-start' : 'top-start',
    setOpen: (open) => {
      const current = openDiscoveryRef.current;
      if (open && !current.disabled && !current.isRefreshing) {
        void current.discover();
      }
    },
  });
  const portal = useDialogDepth() === 0;
  useHeldEscape(menuStore);
  const handleEscape = useMenuEscape(menuStore);
  const isOpen = menuStore.useState('open');
  const [moveDraft, setMoveDraft] = useState<MoveDraft | null>(null);

  if (!workspace.visible && !session?.length) return null;

  if (workspace.recovery != null) {
    const { request, status } = workspace.recovery;
    const pending = status === 'pending';
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span role="status" className="text-text-secondary text-xs">
          {localize(
            pending
              ? 'com_ui_code_workspace_reconciling'
              : 'com_ui_code_workspace_reconcile_failed',
          )}
        </span>
        <button
          type="button"
          className={chipClasses}
          disabled={disabled || pending || reconcilePending}
          onClick={() => reconcile(request)}
        >
          {localize('com_ui_code_workspace_reconcile_retry')}
        </button>
      </div>
    );
  }

  const { transition } = workspace;
  const selectWorkspace = (selection: CodeWorkspaceSelection, inheritCheckout = true) => {
    if (disabled || workspace.locked) return;
    const next = reconcileSelection(workspace, selection, inheritCheckout);
    workspace.rememberSelection(next);
    setConversation((current) => nextAttachedConversation(current, workspace, next));
  };
  const selectWithoutAttached = () => {
    if (disabled || workspace.locked) return;
    setConversation(nextWithoutAttachedConversation);
  };
  const transitionText = transition == null ? null : describeTransition(transition, localize);
  const { moveChoices, chosenTargets, proposed, offersMove, moveReady } = resolveTransitionPlan(
    transition,
    moveDraft,
  );
  const applyTransition = (to: CodeWorkspaceSelection[]) => {
    if (transition == null || disabled || movePending) return;
    applyMove(buildTransitionRequest(transition, to), {
      onSuccess: () => {
        to.forEach((selection) => workspace.rememberSelection(selection));
        setMoveDraft(null);
      },
      onError: (error) => {
        showToast({ message: moveErrorMessage(error), status: 'error' });
      },
    });
  };
  const confirmMove = () => {
    if (!moveReady) return;
    applyTransition(proposed);
  };
  /** An empty target set is the detach: the chat keeps its history and continues without a
   *  workspace, instead of waiting on a machine it cannot reach. */
  const confirmDetach = () => applyTransition([]);
  const { onlyEnvironment, label, checkoutSummaries, requirements, details, description } =
    resolveWorkspaceSummary(workspace, localize);
  const decision = workspace.additionalWorkspaceDecision;
  const toggle = (stored: CodeWorkspaceSelection, id: string) => {
    if (decision == null || disabled || movePending) return;
    const request = buildAdditionalWorkspaceToggle(decision, stored, id);
    if (request == null) return;
    applyMove(request, {
      onSuccess: () => undefined,
      onError: (error) => showToast({ message: moveErrorMessage(error), status: 'error' }),
    });
  };

  const additionalWorkspaces =
    decision == null
      ? null
      : workspace.environments.map((result) => {
          const options = resolveAdditionalWorkspaceOptions(result, decision, session != null);
          if (options == null) return null;
          const { environment } = result;
          const { stored, attached, names, ids } = options;

          return (
            <Ariakit.MenuGroup key={environment.id}>
              {workspace.environments.length > 1 && (
                <Ariakit.MenuGroupLabel className={headingClasses}>
                  {environment.name ?? environment.id}
                </Ariakit.MenuGroupLabel>
              )}
              {ids.map((id) => {
                const has = attached.includes(id);
                const Action = has ? FolderMinus : FolderPlus;
                return (
                  <Ariakit.MenuItem
                    key={id}
                    disabled={
                      disabled ||
                      movePending ||
                      (!has && attached.length >= MAX_ADDITIONAL_CODE_WORKSPACES)
                    }
                    onClick={() => toggle(stored, id)}
                    className={cn(menuItemClasses(), 'touch:min-h-11')}
                  >
                    <Action aria-hidden="true" className="size-4 shrink-0" />
                    <span className="truncate text-sm">
                      {localize(
                        has ? 'com_ui_code_remove_workspace' : 'com_ui_code_add_workspace',
                        { 0: names.get(id) ?? id },
                      )}
                    </span>
                  </Ariakit.MenuItem>
                );
              })}
            </Ariakit.MenuGroup>
          );
        });
  const renderSession = (controls: JSX.Element) => {
    if (session == null) return controls;
    return (
      <section
        aria-labelledby={`${requirementsId}-session`}
        data-testid="session-workspaces"
        className="space-y-2 px-2"
      >
        <div className="flex min-h-8 items-center justify-between gap-2">
          <h3 id={`${requirementsId}-session`} className="text-text-secondary text-xs font-medium">
            {localize('com_ui_session_workspace')}
          </h3>
          {!factsOnly && controls}
        </div>
        {session.map((selection) => {
          const target = workspace.environments.find(
            ({ environment }) => environment.id === selection.environmentId,
          );
          const names = sessionNames(target?.workspaces ?? []);
          const name = (id: string) => names.get(id) ?? id;
          const stored = decision?.from.find(
            ({ environmentId }) => environmentId === selection.environmentId,
          );
          const canDetach = canDetachSessionWorkspace(target, selection, stored);
          const primary = target?.workspaces.find(({ id }) => id === selection.workspaceId);
          const branch = primary?.environment?.ref;
          const checkout = checkoutModes.find(({ value }) => value === selection.checkout);
          const label = primary?.name ?? name(selection.workspaceId);
          const detail = [localize('com_ui_default'), name(selection.workspaceId)].join(': ');
          return (
            <div key={selection.environmentId}>
              <ul className="space-y-1">
                <li className="text-sm">
                  <InfoHoverCard
                    label={`${label}, ${detail}`}
                    text={detail}
                    className="max-w-full text-start"
                  >
                    <span className="truncate">{label}</span>
                  </InfoHoverCard>
                  <p className="text-text-secondary text-xs break-words">
                    {target?.environment.name ?? selection.environmentId}
                  </p>
                  {(branch || checkout) && (
                    <div className="text-text-secondary mt-2 flex flex-wrap gap-2 text-xs font-medium">
                      {branch && (
                        <span className="bg-surface-tertiary flex min-h-8 max-w-full items-center gap-1.5 rounded-lg px-2.5">
                          <GitBranch className="size-4 shrink-0" aria-hidden="true" />
                          <span className="truncate">{branch}</span>
                        </span>
                      )}
                      {checkout && (
                        <span className="bg-surface-tertiary flex min-h-8 items-center gap-1.5 rounded-lg px-2.5">
                          <checkout.icon className="size-4 shrink-0" aria-hidden="true" />
                          {localize(checkout.label)}
                        </span>
                      )}
                    </div>
                  )}
                </li>
                {selection.additionalWorkspaceIds?.map((id) => (
                  <li key={id} className="flex items-center justify-between gap-2 text-sm">
                    <div className="min-w-0 break-words">
                      <div>{name(id)}</div>
                      <div className="text-text-secondary text-xs">
                        {localize('com_ui_session_workspace_attached')}
                      </div>
                    </div>
                    {canDetach && stored?.additionalWorkspaceIds?.includes(id) && (
                      <button
                        type="button"
                        className={chipClasses}
                        disabled={disabled || movePending}
                        aria-label={localize('com_ui_code_remove_workspace', { 0: name(id) })}
                        onClick={() => toggle(stored, id)}
                      >
                        {localize('com_ui_session_workspace_detach')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </section>
    );
  };

  const sealed = workspace.locked && transition == null;
  const recovery = sealed
    ? localize(
        workspace.mode === 'without_attached'
          ? 'com_ui_code_workspace_without_attached_info'
          : 'com_ui_code_workspace_locked_recovery',
      )
    : undefined;
  const buttonDisabled = disabled || movePending;
  const { renamesForMove, buttonLabel } = resolveTriggerState({
    transition,
    offersMove,
    transitionText,
    label,
    session,
    workspaceState: workspace.state,
    localize,
  });
  const { environmentIds, machines, ambiguous } = resolveMachineCandidates(
    workspace,
    onlyEnvironment,
    localize,
  );
  const attention =
    (!workspace.canSubmit &&
      ['missing', 'choose', 'relocatable', 'unavailable'].includes(workspace.state)) ||
    (workspace.undecided && workspace.environments.some((e) => e.state === 'choose'));
  let name = `${localize('com_ui_code_workspace')}: ${label}`;
  if (sealed) name = `${label}. ${recovery}. ${localize('com_ui_retry')}`;
  else if (transitionText) name = `${buttonLabel}. ${transitionText.info}`;
  const triggerDisabled = buttonDisabled && !inspectOnly;
  const testId = renamesForMove ? 'code-workspace-move' : 'code-workspace';
  const hint = buttonDisabled
    ? [transitionText?.info, recovery, description].filter(Boolean).join(' ') || name
    : buttonLabel;
  const trigger = header || named;
  const destination =
    transition?.targets.length === 1 && transition.kind === 'move'
      ? transition.targets[0]
      : undefined;
  const computer = destination?.environment;
  const missing = transition?.from?.find((item) => item.environmentId === computer?.id);
  const machineName = onlyEnvironment?.environment.name ?? onlyEnvironment?.environment.id;
  const first = workspace.environments[0];
  const detached = workspace.mode === 'without_attached';
  const offline = !detached && workspace.environments.some(({ state }) => state === 'unavailable');
  const retryInHeading =
    header &&
    offline &&
    workspace.state === 'unavailable' &&
    transition?.targets.length === 0 &&
    transition.previous.length === 0 &&
    transition.from?.length === 1 &&
    transition.from[0].environmentId === first?.environment.id;
  const folder = first?.workspaces.find(({ id }) => id === first.selected?.workspaceId);
  const machine = first?.environment.name ?? first?.environment.id ?? label;
  const more = workspace.environments.length - 1;
  const heading = detached
    ? localize('com_ui_code_workspace_without_attached')
    : machine + (more > 0 ? ' +' + more : '');
  const path = [folder?.name ?? first?.selected?.workspaceId, folder?.environment?.ref]
    .filter(Boolean)
    .join(' / ');
  const needsPlace =
    !detached && !offline && ['missing', 'relocatable', 'choose'].includes(workspace.state);
  const aside = needsPlace ? localize('com_ui_code_choose_folder') : path;
  const detail = offline ? localize('com_ui_code_offline') : aside;
  const headerLabel = [heading, !detached && detail].filter(Boolean).join(', ');
  const PlaceIcon = needsPlace ? FolderSync : Laptop;
  const MachineIcon = offline ? MonitorOff : PlaceIcon;
  const HeaderIcon = detached ? FolderX : MachineIcon;
  let menuButton = <IconButton label={name} size="sm" shape="control" variant="secondary" />;
  if (trigger) menuButton = <button type="button" />;
  if (header)
    menuButton = (
      <Button variant="header-action" size="sm" type="button" data-workspace-header="" />
    );
  const machineLabel =
    machineName && !workspace.locked && workspace.mode === 'attached'
      ? `${name}, ${machineName}`
      : name;
  return renderSession(
    <Ariakit.MenuProvider store={menuStore}>
      <TooltipAnchor
        description={header ? headerLabel : hint}
        showOnHover={!isOpen}
        render={
          <Ariakit.MenuButton
            render={menuButton}
            disabled={triggerDisabled}
            accessibleWhenDisabled
            data-testid={sealed ? 'code-workspace-locked-status' : testId}
            aria-describedby={requirements.length ? requirementsId : undefined}
            aria-label={header ? headerLabel : machineLabel}
            className={cn(
              trigger && !header && chipClasses,
              'relative',
              header ? 'h-9 max-w-72 min-w-10.5 gap-2 px-3' : 'min-w-0',
              header && needsPlace && 'max-md:gap-1 max-md:px-2',
              header &&
                (offline || needsPlace) &&
                'max-[24rem]:gap-1 max-[24rem]:px-1.5 max-[22.5rem]:px-0.5',
              isOpen && 'bg-surface-hover',
              triggerDisabled && 'cursor-not-allowed opacity-50',
              triggerDisabled && disabledFillClasses,
            )}
          />
        }
      >
        {header ? (
          <>
            <HeaderIcon
              className={cn('size-4 shrink-0', (offline || needsPlace) && 'max-[22.5rem]:hidden')}
              aria-hidden="true"
            />
            {!needsPlace && (
              <span className={cn('hidden truncate md:block', !offline && '@max-[42rem]:hidden')}>
                {heading}
              </span>
            )}
            {(offline || needsPlace) && (
              <span className="text-text-secondary max-md:text-text-primary min-w-0 truncate font-normal max-[22.5rem]:text-xs">
                {needsPlace ? (
                  <>
                    <span className="max-md:hidden">{detail}</span>
                    <span className="md:hidden">{localize('com_ui_workspace_choose')}</span>
                  </>
                ) : (
                  detail
                )}
              </span>
            )}
          </>
        ) : (
          <>
            <FolderCog aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
            <span className={trigger ? 'max-w-[12rem] truncate' : 'sr-only'}>{buttonLabel}</span>
            {machineName && workspace.mode === 'attached' && (
              <span className="sr-only">{machineName}</span>
            )}
          </>
        )}
        {trigger && !header && <ChevronDown aria-hidden="true" className="size-3" />}
        {attention && !(header && (offline || needsPlace)) && (
          <span
            aria-hidden="true"
            className="bg-status-warning ring-presentation absolute -end-0.5 -top-0.5 size-2 rounded-full ring-2"
          />
        )}
      </TooltipAnchor>
      {header && offline && (
        <HeaderRetry
          disabled={buttonDisabled}
          refreshing={isRefreshing}
          label={localize('com_ui_retry')}
          run={refresh}
        />
      )}
      <WorkspaceRequirements id={requirementsId} requirements={requirements} />
      <Ariakit.Menu
        portal={portal}
        gutter={8}
        unmountOnHide
        hideOnEscape={handleEscape}
        aria-label={localize('com_ui_code_workspace')}
        className={workspaceMenu}
        style={{ zIndex }}
      >
        {transition != null && transitionText != null ? (
          <>
            {transition.kind !== 'detach' &&
              (computer && destination ? (
                <div className="flex items-start gap-1.5 px-2.5 pt-2 pb-1 text-sm">
                  <p className="min-w-0 flex-1 wrap-anywhere">
                    {destination.state === 'missing'
                      ? localize('com_ui_code_folder_gone', {
                          0: missing?.workspaceId ?? label,
                          1: computer.name ?? computer.id,
                        })
                      : localize('com_ui_code_folder_moved', { 0: computer.name ?? computer.id })}
                  </p>
                  <InfoHoverCard label={localize('com_ui_more_info')} text={transitionText.info} />
                </div>
              ) : (
                <p
                  className={retryInHeading ? 'sr-only' : 'text-text-secondary px-2.5 py-2 text-sm'}
                >
                  {transitionText.info}
                </p>
              ))}
            {transition.from?.map((stored) => {
              const target = workspace.environments.find(
                (t) => t.environment.id === stored.environmentId,
              );
              if (
                !target ||
                transition.targets.some((t) => t.environment.id === stored.environmentId)
              )
                return null;
              const folder = target.workspaces.find((w) => w.id === stored.workspaceId);
              const mode = checkoutModes.find((c) => c.value === stored.checkout);
              return (
                <Ariakit.MenuGroup key={stored.environmentId}>
                  <div className="flex items-center">
                    <Ariakit.MenuGroupLabel
                      className={cn(headingClasses, 'flex min-w-0 items-center gap-2')}
                    >
                      {retryInHeading && (
                        <MonitorOff className="size-4 shrink-0" aria-hidden="true" />
                      )}
                      <MachineName
                        machine={target.environment}
                        showId={ambiguous.has(stored.environmentId)}
                        truncate
                      />
                      {target.state === 'unavailable' && localize('com_ui_code_offline')}
                    </Ariakit.MenuGroupLabel>
                    {retryInHeading && (
                      <Retry
                        compact
                        busy={buttonDisabled || isRefreshing}
                        label={localize('com_ui_retry')}
                        run={refresh}
                      />
                    )}
                  </div>
                  <div className="space-y-3 px-2.5 py-1.5 text-sm">
                    <div className="flex items-center gap-2.5">
                      <Folder className="size-4 shrink-0" aria-hidden="true" />
                      <span className="flex-1 truncate">{folder?.name ?? stored.workspaceId}</span>
                      <span className="text-text-secondary truncate text-xs">
                        {folder?.environment?.ref}
                      </span>
                      <Check className="size-4 shrink-0" aria-hidden="true" />
                    </div>
                    {mode && (
                      <div className="flex items-center gap-2.5">
                        <mode.icon className="size-4" aria-hidden="true" />
                        <span className="flex-1">{localize(mode.label)}</span>
                        <Check className="size-4 shrink-0" aria-hidden="true" />
                      </div>
                    )}
                  </div>
                </Ariakit.MenuGroup>
              );
            })}
            {transition.targets.map((target) => (
              <Folders
                localize={localize}
                key={target.environment.id}
                single={transition.targets.length === 1}
                target={target}
                disabled={buttonDisabled}
                showId={ambiguous.has(target.environment.id)}
                selected={chosenWorkspaceId(target, moveChoices)}
                checkout={
                  chosenTargets.find(({ environmentId }) => environmentId === target.environment.id)
                    ?.checkout
                }
                onSelect={(selection) =>
                  setMoveDraft(
                    stageTransitionChoice(transition, moveChoices, chosenTargets, selection),
                  )
                }
              />
            ))}

            {offersMove && (
              <Ariakit.MenuItem
                disabled={disabled || !moveReady || movePending}
                hideOnClick={true}
                onClick={confirmMove}
                aria-label={transitionText.label}
                render={
                  <Button type="button" variant="submit" size="compact-touch" className="m-1.5" />
                }
              >
                {localize('com_ui_continue')}
              </Ariakit.MenuItem>
            )}
            {additionalWorkspaces}
            {transition.detachable && (
              <Ariakit.MenuItem
                data-testid="code-workspace-detach"
                disabled={disabled || movePending}
                hideOnClick={true}
                onClick={confirmDetach}
                className={cn(menuItemClasses(), 'touch:min-h-11 mt-2 text-sm')}
                aria-label={localize('com_ui_code_workspace_detach')}
              >
                <FolderX className="size-4 shrink-0" aria-hidden="true" />
                {localize('com_ui_code_workspace_without_attached')}
              </Ariakit.MenuItem>
            )}
          </>
        ) : (
          <>
            {sealed && workspace.mode === 'without_attached' ? (
              <p className="px-2.5 py-1.5 text-sm">{label}</p>
            ) : (
              <>
                {/* Keep absolute screen reader labels inside the scroller so they cannot extend the menu. */}
                <More className="relative min-h-0">
                  {workspace.environments.map((target) => (
                    <Folders
                      key={target.environment.id}
                      target={target}
                      localize={localize}
                      showId={ambiguous.has(target.environment.id)}
                      draft
                      single={onlyEnvironment != null}
                      locked={workspace.locked}
                      disabled={buttonDisabled}
                      selected={
                        workspace.mode === 'attached' ? target.selected?.workspaceId : undefined
                      }
                      checkout={target.selected?.checkout}
                      onSelect={selectWorkspace}
                    />
                  ))}
                  {isOpen &&
                    !workspace.locked &&
                    [...machines.values()]
                      .filter((m) => !environmentIds.has(m.id))
                      .map((machine) => (
                        <Alternative
                          key={machine.id}
                          machine={machine}
                          disabled={buttonDisabled}
                          showId={ambiguous.has(machine.id)}
                          localize={localize}
                          onSelect={selectWorkspace}
                          useMachineStatus={useMachineStatus}
                        />
                      ))}
                </More>
                {onlyEnvironment && workspace.mode === 'attached' && (
                  <Files
                    target={onlyEnvironment}
                    single
                    draft
                    locked={workspace.locked}
                    localize={localize}
                    selected={onlyEnvironment.selected?.workspaceId}
                    checkout={onlyEnvironment.selected?.checkout}
                    disabled={buttonDisabled}
                    showId={false}
                    onSelect={selectWorkspace}
                  />
                )}
              </>
            )}
          </>
        )}
        {!transition && additionalWorkspaces}
        {!transition &&
          details.length > 0 &&
          !(
            workspace.state === 'choose' &&
            workspace.environments.some((t) => t.state === 'choose' && t.requiredBy?.length)
          ) && (
            <WorkspaceRequirements
              id={`${requirementsId}-details`}
              requirements={details}
              visible
            />
          )}
        {sealed && workspace.state !== 'ready' && (
          <p className="text-text-secondary px-2.5 py-1.5 text-xs">{recovery}</p>
        )}
        {!retryInHeading &&
          (sealed ||
            workspace.state === 'unavailable' ||
            workspace.state === 'missing' ||
            workspace.state === 'unsupported') && (
            <Retry
              busy={buttonDisabled || isRefreshing}
              label={localize(sealed ? 'com_ui_retry' : 'com_ui_refresh')}
              run={refresh}
            />
          )}
        {!workspace.locked && workspace.supportsEnvironmentDecisions && (
          <Ariakit.MenuItemRadio
            name="codeEnvironmentMode"
            value="without_attached"
            checked={workspace.mode === 'without_attached'}
            hideOnClick={true}
            disabled={buttonDisabled}
            onChange={selectWithoutAttached}
            className={cn(
              menuItemClasses(workspace.mode === 'without_attached'),
              'touch:min-h-11 mt-2 shrink-0',
            )}
          >
            <FolderX className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
              {localize('com_ui_code_workspace_without_attached')}
            </span>
            {workspace.mode === 'without_attached' && (
              <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
            )}
          </Ariakit.MenuItemRadio>
        )}
      </Ariakit.Menu>
      {workspace.environments.length > 1 && (
        <WorkspaceRequirements
          id={`${requirementsId}-checkouts`}
          requirements={checkoutSummaries}
        />
      )}
    </Ariakit.MenuProvider>,
  );
}
