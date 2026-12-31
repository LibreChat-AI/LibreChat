import { Fragment, useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { MAX_ADDITIONAL_CODE_WORKSPACES } from 'librechat-data-provider';
import {
  cn,
  DropdownPopup,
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
  Monitor,
  FolderX,
  GitFork,
  RefreshCw,
  FolderSync,
  GitBranch,
  FolderGit2,
  ChevronDown,
  WandSparkles,
  GitBranchPlus,
} from 'lucide-react';
import type { TConversation, CodeWorkspaceSelection } from 'librechat-data-provider';
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';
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
  findAlternateMachine,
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

export type { WorkspaceLocalize, WorkspaceMachineQuery, CodeWorkspaceMenuWorkspace };

export type CodeWorkspaceMenuProps = {
  setConversation: Dispatch<SetStateAction<TConversation | null>>;
  workspace: CodeWorkspaceMenuWorkspace;
  session?: CodeWorkspaceSelection[];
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
  /** Called on every render. Reads one machine's workspaces while its menu is open. */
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
    value: 'auto',
    icon: WandSparkles,
    label: 'com_ui_code_checkout_automatic',
    info: 'com_ui_code_checkout_automatic_info',
    chip: 'com_ui_code_checkout_automatic_chip',
  },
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
];

/**
 * Ariakit moves focus into a menu only once the popover is positioned, after the menu is shown.
 * Arrow keys pressed before then already move focus onto an item; that item keeps it, so the
 * deferred focus never sends the reader back to the first one.
 */
function takesInitialFocus(element: HTMLElement | null): boolean {
  const menu = element?.closest('[role="menu"]');
  const focused = element?.ownerDocument.activeElement;
  return menu == null || focused == null || focused === menu || !menu.contains(focused);
}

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

function EnvironmentWorkspaces({
  environment,
  requiredBy,
  workspaces,
  emptyLabel,
  hideOnClick,
  isSelected,
  onSelect,
  checkout,
  allowCheckoutSelection = false,
  allowAutoCheckout = false,
  showId = false,
  localize,
}: {
  environment: CodeWorkspaceEnvironmentResult['environment'];
  requiredBy?: CodeWorkspaceEnvironmentResult['requiredBy'];
  workspaces: CodeWorkspaceEnvironmentResult['workspaces'];
  emptyLabel: string;
  hideOnClick: boolean;
  isSelected: (workspaceId: string) => boolean;
  onSelect: (selection: CodeWorkspaceSelection, inheritCheckout?: boolean) => void;
  checkout?: CodeWorkspaceSelection['checkout'];
  allowCheckoutSelection?: boolean;
  /** Offers Auto, which clears an override back to the worker's policy. */
  allowAutoCheckout?: boolean;
  /** Another machine shares this one's name, so the heading carries its id. */
  showId?: boolean;
  localize: WorkspaceLocalize;
}) {
  const { chipMenuHeadingClasses: headingClasses, chipMenuItemClasses: menuItemClasses } =
    composerChipClasses();
  const owners = requiredBy?.map(({ id, name }) => name || id).join(', ');
  const currentCheckout: CheckoutChoice | undefined = allowAutoCheckout
    ? (checkout ?? 'auto')
    : checkout;
  const sharedNames = repeatedNames(workspaces.map(({ id, name }) => name ?? id));
  /** The group's label names the machine, so assistive technology announces it with the rows. */
  return (
    <Ariakit.MenuGroup data-code-environment-id={environment.id}>
      <Ariakit.MenuGroupLabel className={cn(headingClasses, 'flex min-w-0 items-baseline gap-1.5')}>
        <MachineName machine={environment} showId={showId} />
        {owners && (
          <span className="text-text-tertiary min-w-0 truncate font-normal">
            {localize('com_ui_code_workspace_used_by', { 0: owners })}
          </span>
        )}
      </Ariakit.MenuGroupLabel>
      {workspaces.length === 0 && (
        <div className="text-text-secondary px-2.5 py-1.5 text-sm">{emptyLabel}</div>
      )}
      {workspaces.map((descriptor) => {
        const selected = isSelected(descriptor.id);
        /** A sibling with the same name keeps its id visible, so the two rows never read alike. */
        const source = [
          descriptor.environment?.repo,
          descriptor.environment?.ref,
          sharedNames.has(descriptor.name ?? descriptor.id) ? descriptor.id : undefined,
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <Fragment key={descriptor.id}>
            <Ariakit.MenuItemRadio
              name={`codeWorkspace:${environment.id}`}
              value={descriptor.id}
              checked={selected}
              hideOnClick={hideOnClick}
              onChange={() =>
                onSelect({ environmentId: environment.id, workspaceId: descriptor.id })
              }
              className={menuItemClasses(selected)}
            >
              <Folder className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
              <span className="text-text-primary min-w-0 truncate text-sm font-medium">
                {descriptor.name ?? descriptor.id}
              </span>
              <span className="text-text-tertiary min-w-0 flex-1 truncate text-xs">{source}</span>
              {selected && (
                <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
              )}
            </Ariakit.MenuItemRadio>
            {selected &&
              allowCheckoutSelection &&
              environment.configSchema?.workspaces?.allowCheckoutSelection === true &&
              checkoutModes
                .filter(({ value }) =>
                  availableEnvironmentCheckoutChoices(descriptor, allowAutoCheckout).includes(
                    value,
                  ),
                )
                .map(({ value, icon: ModeIcon, label }) => (
                  <Ariakit.MenuItemRadio
                    key={value}
                    name={`codeCheckout:${environment.id}`}
                    value={value}
                    checked={currentCheckout === value}
                    hideOnClick={hideOnClick}
                    className={cn(menuItemClasses(currentCheckout === value), 'ps-8')}
                    onChange={() =>
                      value === 'auto'
                        ? onSelect(
                            { environmentId: environment.id, workspaceId: descriptor.id },
                            false,
                          )
                        : onSelect({
                            environmentId: environment.id,
                            workspaceId: descriptor.id,
                            checkout: value,
                          })
                    }
                  >
                    <ModeIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
                      {localize(label)}
                    </span>
                    {currentCheckout === value && (
                      <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                    )}
                  </Ariakit.MenuItemRadio>
                ))}
          </Fragment>
        );
      })}
    </Ariakit.MenuGroup>
  );
}

function GitContext({
  target,
  disabled,
  locked,
  onSelect,
  localize,
}: {
  target: CodeWorkspaceEnvironmentResult;
  disabled: boolean;
  locked: boolean;
  onSelect?: (selection: CodeWorkspaceSelection, inheritCheckout?: boolean) => void;
  localize: WorkspaceLocalize;
}) {
  const {
    chipClasses,
    infoChipClasses,
    chipMenuClasses: menuClasses,
    chipMenuHeadingClasses: headingClasses,
    chipMenuItemClasses: menuItemClasses,
  } = composerChipClasses();
  const zIndex = usePopoverZIndex();
  const checkoutStore = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-start' });
  const handleEscape = useMenuEscape(checkoutStore);
  const portal = useDialogDepth() === 0;
  useHeldEscape(checkoutStore);
  const checkoutOpen = checkoutStore.useState('open');
  const git = resolveGitContext(target, locked);
  if (git == null) return null;
  const {
    descriptor,
    supportsWorktree,
    checkout,
    checkoutEditable,
    showLinkedWorktrees,
    currentChoice,
    availableChoices,
  } = git;
  const current = checkoutModes.find(({ value }) => value === currentChoice);
  const options = checkoutModes.filter(({ value }) => availableChoices.includes(value));
  const chooseCheckout = (choice: CheckoutChoice) => {
    if (target.selected == null || !checkoutEditable || disabled) return;
    onSelect?.(buildCheckoutSelection(target.selected, choice), false);
  };
  const CurrentIcon = current?.icon ?? WandSparkles;
  return (
    <>
      {descriptor.environment?.ref && (
        <TooltipAnchor
          description={localize('com_ui_code_branch_info')}
          render={<span className={cn(infoChipClasses, 'max-w-full min-w-0')} />}
        >
          <GitBranch className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          <span
            data-testid="code-branch"
            aria-label={`${localize('com_ui_code_branch')}: ${descriptor.environment.ref}`}
            className="max-w-[12rem] min-w-0 truncate"
          >
            {descriptor.environment.ref}
          </span>
        </TooltipAnchor>
      )}
      {(supportsWorktree || checkout != null || checkoutEditable) && current != null && (
        <Ariakit.MenuProvider store={checkoutStore}>
          <TooltipAnchor
            description={localize(current.info)}
            showOnHover={!checkoutOpen}
            render={
              <Ariakit.MenuButton
                data-testid="code-checkout"
                disabled={disabled || !checkoutEditable}
                accessibleWhenDisabled={true}
                aria-label={`${localize('com_ui_code_checkout_mode')}: ${localize(current.label)}`}
                className={cn(
                  chipClasses,
                  checkoutOpen && 'bg-surface-hover',
                  'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
                  disabledFillClasses,
                )}
              />
            }
          >
            <CurrentIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-[12rem] min-w-0 truncate">{localize(current.chip)}</span>
            {checkoutEditable && (
              <ChevronDown
                className={cn(
                  'text-text-secondary size-3 shrink-0 transition-transform',
                  checkoutOpen && 'rotate-180',
                )}
                aria-hidden="true"
              />
            )}
          </TooltipAnchor>
          <Ariakit.Menu
            portal={portal}
            gutter={8}
            unmountOnHide
            autoFocusOnShow={takesInitialFocus}
            hideOnEscape={handleEscape}
            className={menuClasses}
            style={{ zIndex }}
          >
            <Ariakit.MenuHeading render={<div />} className={headingClasses}>
              {localize('com_ui_code_checkout_mode')}
            </Ariakit.MenuHeading>
            {options.map(({ value, icon: ModeIcon, label, info }) => {
              const selected = value === current.value;
              return (
                <Ariakit.MenuItemRadio
                  key={value}
                  name="codeCheckout"
                  value={value}
                  checked={selected}
                  disabled={disabled}
                  hideOnClick={true}
                  onChange={() => chooseCheckout(value)}
                  className={cn(menuItemClasses(selected), 'items-start')}
                >
                  <ModeIcon
                    className="text-text-secondary mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 text-start">
                    <span className="text-text-primary block text-sm font-medium">
                      {localize(label)}
                    </span>
                    <span className="text-text-secondary block text-xs">{localize(info)}</span>
                  </span>
                  {selected && (
                    <Check
                      className="text-text-primary mt-0.5 size-4 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </Ariakit.MenuItemRadio>
              );
            })}
          </Ariakit.Menu>
        </Ariakit.MenuProvider>
      )}
      {showLinkedWorktrees && (
        <TooltipAnchor
          description={localize('com_ui_code_linked_worktrees_info')}
          render={<span className={chipClasses} />}
        >
          <GitFork className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          <span>{localize('com_ui_code_linked_worktrees')}</span>
        </TooltipAnchor>
      )}
    </>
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
  disabled,
  localize,
  showToast,
  refresh,
  isRefreshing,
  movePending,
  reconcilePending,
  applyMove,
  reconcile,
  useMachineStatus,
  moveErrorMessage,
}: CodeWorkspaceMenuProps): JSX.Element | null {
  const requirementsId = useId();
  const zIndex = usePopoverZIndex();
  const {
    chipClasses,
    chipMenuClasses: menuClasses,
    chipMenuHeadingClasses: headingClasses,
    chipMenuItemClasses: menuItemClasses,
  } = composerChipClasses();
  const menuStore = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-start' });
  const portal = useDialogDepth() === 0;
  useHeldEscape(menuStore);
  const handleEscape = useMenuEscape(menuStore);
  const isOpen = menuStore.useState('open');
  const machineMenuStore = Ariakit.useMenuStore({ focusLoop: true, placement: 'top-start' });
  useHeldEscape(machineMenuStore);
  const handleMachineEscape = useMenuEscape(machineMenuStore);
  const machineMenuOpen = machineMenuStore.useState('open');
  const [machineId, setMachineId] = useState<string | null>(null);
  const [attachmentMenu, setAttachmentMenu] = useState<string | null>(null);
  const machine = findAlternateMachine(workspace, machineId);
  const machineQuery = useMachineStatus(
    machine?.id ?? null,
    isOpen && machine != null && !workspace.locked,
  );
  const machineStatus = machineQuery.data;
  const machineReady = isMachineStatusReady(machine, machineStatus);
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
  const Icon =
    workspace.mode === 'without_attached' ||
    workspace.state === 'missing' ||
    workspace.state === 'unavailable'
      ? FolderX
      : Folder;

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
          const { stored, attached, ids } = options;
          const names = session == null ? options.names : sessionNames(result.workspaces);
          return (
            <DropdownPopup
              key={environment.id}
              menuId={`${requirementsId}-attachments-${environment.id}`}
              portal={portal}
              focusLoop
              unmountOnHide
              isOpen={attachmentMenu === environment.id}
              setIsOpen={(open) => {
                if (open) {
                  setAttachmentMenu(environment.id);
                  return;
                }
                setAttachmentMenu((current) => (current === environment.id ? null : current));
              }}
              items={ids.map((id) => ({
                id,
                label: localize(
                  attached.includes(id)
                    ? 'com_ui_code_remove_workspace'
                    : 'com_ui_code_add_workspace',
                  { 0: names.get(id) ?? id },
                ),
                disabled:
                  !attached.includes(id) && attached.length >= MAX_ADDITIONAL_CODE_WORKSPACES,
                onClick: () => toggle(stored, id),
              }))}
              trigger={
                <Ariakit.MenuButton
                  className={chipClasses}
                  disabled={disabled || movePending}
                  aria-busy={movePending}
                  aria-label={`${localize(session == null ? 'com_ui_code_additional_workspaces' : 'com_ui_session_workspace_attach')}: ${environment.name ?? environment.id}`}
                >
                  <Folder className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  {session == null
                    ? localize('com_ui_code_additional_workspaces_count', { 0: attached.length })
                    : localize('com_ui_session_workspace_attach')}
                </Ariakit.MenuButton>
              }
            />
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
        <h3 id={`${requirementsId}-session`} className="text-text-secondary text-xs font-medium">
          {localize('com_ui_session_workspaces')}
        </h3>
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
          return (
            <div key={selection.environmentId}>
              <p className="text-text-secondary text-xs break-words">
                {target?.environment.name ?? selection.environmentId}
              </p>
              <ul className="space-y-1">
                <li className="flex items-start justify-between gap-2 text-sm">
                  <span className="min-w-0 break-words">{name(selection.workspaceId)}</span>
                  <span className="text-text-secondary text-xs">{localize('com_ui_default')}</span>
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
        {controls}
      </section>
    );
  };

  if (workspace.locked && transition == null) {
    /** A sealed decision with no transition on offer only reports where this chat runs: without a
     *  workspace by its own recorded choice, or on a machine that needs attention. Whether that is
     *  worth showing at all is `visible`, above. */
    const recovery =
      workspace.mode === 'without_attached'
        ? localize('com_ui_code_workspace_without_attached_info')
        : localize('com_ui_code_workspace_locked_recovery');
    return renderSession(
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {session == null && onlyEnvironment != null && workspace.mode !== 'without_attached' && (
          <span data-testid="code-machine-status" className={cn(chipClasses, 'max-w-full min-w-0')}>
            <Monitor className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-[12rem] min-w-0 truncate">
              {onlyEnvironment.environment.name ?? onlyEnvironment.environment.id}
            </span>
          </span>
        )}
        {(session == null || workspace.state !== 'ready') && (
          <div className="flex min-w-0 items-center">
            <TooltipAnchor
              description={
                requirements.length > 0 ? description : [recovery, ...checkoutSummaries].join(' ')
              }
              render={
                <Ariakit.Button
                  type="button"
                  data-testid="code-workspace-locked-status"
                  disabled={disabled || isRefreshing}
                  accessibleWhenDisabled={true}
                  onClick={() => void refresh()}
                  aria-label={`${label}. ${recovery}. ${localize('com_ui_retry')}`}
                  aria-describedby={requirements.length > 0 ? requirementsId : undefined}
                  aria-busy={isRefreshing}
                  className={cn(chipClasses, 'max-w-full min-w-0')}
                />
              }
            >
              <Icon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
              <span role="status" className="max-w-[16rem] min-w-0 truncate">
                {label}
              </span>
              <RefreshCw className="text-text-secondary size-3 shrink-0" aria-hidden="true" />
            </TooltipAnchor>
            <WorkspaceRequirements id={requirementsId} requirements={requirements} />
          </div>
        )}
        {onlyEnvironment != null && workspace.mode !== 'without_attached' && (
          <GitContext
            localize={localize}
            target={onlyEnvironment}
            disabled={disabled}
            locked={true}
          />
        )}
        {workspace.environments.length > 1 && (
          <WorkspaceRequirements
            id={`${requirementsId}-checkouts`}
            requirements={checkoutSummaries}
          />
        )}
        {additionalWorkspaces}
      </div>,
    );
  }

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
  const ButtonIcon = renamesForMove ? FolderSync : Icon;
  const ConfirmIcon = transition?.kind === 'attach' ? Folder : FolderSync;
  const { environmentIds, machines, ambiguous, showMachinePicker, machineLabel } =
    resolveMachineCandidates(workspace, onlyEnvironment, localize);

  return renderSession(
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {session == null &&
        workspace.locked &&
        onlyEnvironment != null &&
        workspace.mode !== 'without_attached' && (
          <span data-testid="code-machine-status" className={cn(chipClasses, 'max-w-full min-w-0')}>
            <Monitor className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-[12rem] min-w-0 truncate">
              {onlyEnvironment.environment.name ?? onlyEnvironment.environment.id}
            </span>
          </span>
        )}
      {showMachinePicker && (
        <Ariakit.MenuProvider store={machineMenuStore}>
          <TooltipAnchor
            description={localize('com_ui_code_environment_choose_machine')}
            render={
              <Ariakit.MenuButton
                data-testid="code-machine"
                disabled={buttonDisabled}
                aria-label={`${localize('com_ui_code_machine')}: ${machineLabel}`}
                className={cn(
                  chipClasses,
                  'max-w-full min-w-0',
                  machineMenuOpen && 'bg-surface-hover',
                )}
              />
            }
          >
            <Monitor className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-[12rem] min-w-0 truncate">{machineLabel}</span>
            <ChevronDown className="text-text-secondary size-3 shrink-0" aria-hidden="true" />
          </TooltipAnchor>
          <Ariakit.Menu
            portal={portal}
            gutter={8}
            unmountOnHide
            autoFocusOnHide={() => !menuStore.getState().open}
            hideOnEscape={handleMachineEscape}
            className={menuClasses}
            style={{ zIndex }}
          >
            <Ariakit.MenuHeading render={<div />} className={headingClasses}>
              {localize('com_ui_code_machine')}
            </Ariakit.MenuHeading>
            {[...machines.values()].map((candidate) => (
              <Ariakit.MenuItem
                key={candidate.id}
                disabled={buttonDisabled}
                hideOnClick={true}
                className={menuItemClasses(environmentIds.has(candidate.id))}
                onClick={() => {
                  setMachineId(candidate.id);
                  menuStore.setAutoFocusOnShow(true);
                  menuStore.show();
                }}
              >
                <Monitor className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                <span className="text-text-primary flex min-w-0 flex-1 items-baseline gap-1.5 text-start text-sm">
                  <MachineName
                    machine={candidate}
                    showId={ambiguous.has(candidate.id)}
                    truncate={true}
                  />
                </span>
                {workspace.mode === 'attached' && environmentIds.has(candidate.id) && (
                  <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                )}
              </Ariakit.MenuItem>
            ))}
          </Ariakit.Menu>
        </Ariakit.MenuProvider>
      )}
      <Ariakit.MenuProvider store={menuStore}>
        <div className="flex min-w-0 items-center">
          <TooltipAnchor
            description={
              [transitionText?.info, description].filter(Boolean).join(' ') ||
              localize('com_ui_code_workspace')
            }
            render={
              <Ariakit.MenuButton
                disabled={buttonDisabled}
                accessibleWhenDisabled={true}
                onClick={() => setMachineId(null)}
                onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setMachineId(null);
                }}
                data-testid={renamesForMove ? 'code-workspace-move' : 'code-workspace'}
                aria-describedby={requirements.length > 0 ? requirementsId : undefined}
                aria-label={
                  transitionText == null
                    ? `${localize('com_ui_code_workspace')}: ${label}`
                    : `${buttonLabel}. ${transitionText.info}`
                }
                className={cn(
                  chipClasses,
                  'max-w-full min-w-0',
                  isOpen && 'bg-surface-hover',
                  buttonDisabled && 'cursor-not-allowed opacity-50',
                  buttonDisabled && disabledFillClasses,
                )}
              />
            }
          >
            <ButtonIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="max-w-[12rem] min-w-0 truncate">{buttonLabel}</span>
            <ChevronDown
              className={cn(
                'text-text-secondary size-3 shrink-0 transition-transform',
                isOpen && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </TooltipAnchor>
          <WorkspaceRequirements id={requirementsId} requirements={requirements} />
        </div>
        <Ariakit.Menu
          portal={portal}
          gutter={8}
          unmountOnHide={true}
          hideOnEscape={handleEscape}
          aria-label={localize('com_ui_code_workspace')}
          className={menuClasses}
          style={{ zIndex }}
        >
          {transition != null && transitionText != null ? (
            <>
              <Ariakit.MenuHeading render={<div />} className={headingClasses}>
                {transitionText.label}
              </Ariakit.MenuHeading>
              <p className="text-text-secondary px-2.5 pb-2 text-xs">{transitionText.info}</p>
              {transition.targets.map((target) => (
                <EnvironmentWorkspaces
                  localize={localize}
                  key={target.environment.id}
                  environment={target.environment}
                  showId={ambiguous.has(target.environment.id)}
                  requiredBy={target.requiredBy}
                  workspaces={target.workspaces}
                  emptyLabel={localize('com_ui_code_workspace_unavailable')}
                  hideOnClick={false}
                  isSelected={(workspaceId) =>
                    chosenWorkspaceId(target, moveChoices) === workspaceId
                  }
                  allowCheckoutSelection={true}
                  checkout={
                    chosenTargets.find(
                      ({ environmentId }) => environmentId === target.environment.id,
                    )?.checkout
                  }
                  onSelect={(selection) =>
                    setMoveDraft(
                      stageTransitionChoice(transition, moveChoices, chosenTargets, selection),
                    )
                  }
                />
              ))}
              <Ariakit.MenuSeparator className="border-border-light my-1 h-0 w-full border-t" />
              {offersMove && (
                <Ariakit.MenuItem
                  disabled={disabled || !moveReady || movePending}
                  hideOnClick={true}
                  onClick={confirmMove}
                  className={menuItemClasses()}
                >
                  <ConfirmIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  <span className="text-text-primary min-w-0 flex-1 truncate text-start text-sm font-medium">
                    {transitionText.label}
                  </span>
                </Ariakit.MenuItem>
              )}
              {transition.detachable && (
                <Ariakit.MenuItem
                  data-testid="code-workspace-detach"
                  disabled={disabled || movePending}
                  hideOnClick={true}
                  onClick={confirmDetach}
                  className={cn(menuItemClasses(), 'items-start')}
                >
                  <FolderX
                    className="text-text-secondary mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 text-start">
                    <div className="text-text-primary truncate text-sm font-medium">
                      {localize('com_ui_code_workspace_detach')}
                    </div>
                    <p className="text-text-secondary text-xs">
                      {localize('com_ui_code_workspace_detach_info')}
                    </p>
                  </div>
                </Ariakit.MenuItem>
              )}
            </>
          ) : (
            <>
              {workspace.supportsEnvironmentDecisions && (
                <Ariakit.MenuItemRadio
                  name="codeEnvironmentMode"
                  value="without_attached"
                  checked={workspace.mode === 'without_attached'}
                  hideOnClick={true}
                  onChange={selectWithoutAttached}
                  className={menuItemClasses(workspace.mode === 'without_attached')}
                >
                  <FolderX className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  <span className="text-text-primary min-w-0 truncate text-sm font-medium">
                    {localize('com_ui_code_workspace_without_attached')}
                  </span>
                  <span className="text-text-tertiary min-w-0 flex-1 truncate text-xs">
                    {localize('com_ui_code_workspace_without_attached_info')}
                  </span>
                  {workspace.mode === 'without_attached' && (
                    <Check className="text-text-primary size-4 shrink-0" aria-hidden="true" />
                  )}
                </Ariakit.MenuItemRadio>
              )}
              {workspace.environments
                .filter(({ environment }) => machineId == null || environment.id === machineId)
                .map(({ environment, state, workspaces, selected, requiredBy }) => (
                  <EnvironmentWorkspaces
                    localize={localize}
                    key={environment.id}
                    environment={environment}
                    showId={ambiguous.has(environment.id)}
                    requiredBy={requiredBy}
                    workspaces={workspaces}
                    emptyLabel={localize(stateLabels[state] ?? 'com_ui_code_workspace_unavailable')}
                    hideOnClick={true}
                    isSelected={(workspaceId) =>
                      workspace.mode === 'attached' && workspaceId === selected?.workspaceId
                    }
                    onSelect={selectWorkspace}
                    checkout={selected?.checkout}
                    /** One environment gets the checkout chip in the rail; several share it here,
                     *  one set of choices under each environment's selected workspace. */
                    allowCheckoutSelection={!workspace.locked && workspace.environments.length > 1}
                    allowAutoCheckout={true}
                  />
                ))}
              {machine != null &&
                (machineReady ? (
                  <EnvironmentWorkspaces
                    localize={localize}
                    environment={machine}
                    showId={ambiguous.has(machine.id)}
                    workspaces={machineStatus?.workspaces ?? []}
                    emptyLabel={localize('com_ui_code_workspace_unavailable')}
                    hideOnClick={true}
                    isSelected={() => false}
                    onSelect={selectWorkspace}
                  />
                ) : (
                  <Ariakit.MenuItem
                    hideOnClick={false}
                    className={menuItemClasses()}
                    disabled={
                      buttonDisabled ||
                      machineQuery?.isLoading ||
                      machineQuery?.isFetching ||
                      isDeniedError(machineQuery?.error)
                    }
                    aria-busy={machineQuery?.isLoading || machineQuery?.isFetching || undefined}
                    onClick={() => {
                      if (!isDeniedError(machineQuery?.error)) {
                        void machineQuery?.refetch();
                      }
                    }}
                  >
                    {!isDeniedError(machineQuery?.error) && (
                      <RefreshCw
                        className="text-text-secondary size-4 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span role="status" className="text-text-secondary text-sm">
                      {localize(
                        machineQuery?.isLoading || machineQuery?.isFetching
                          ? 'com_ui_code_workspace_loading'
                          : 'com_ui_code_workspace_unavailable',
                      )}
                    </span>
                  </Ariakit.MenuItem>
                ))}
            </>
          )}
          <WorkspaceRequirements id={`${requirementsId}-details`} requirements={details} visible />
          <Ariakit.MenuSeparator className="border-border-light my-1 h-0 w-full border-t" />
          <Ariakit.MenuItem
            disabled={buttonDisabled || isRefreshing}
            hideOnClick={false}
            onClick={() => void refresh()}
            aria-busy={isRefreshing}
            className={menuItemClasses()}
          >
            <RefreshCw className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
            <span className="text-text-primary text-sm font-medium">
              {localize('com_ui_refresh')}
            </span>
          </Ariakit.MenuItem>
        </Ariakit.Menu>
        {workspace.environments.length > 1 && (
          <WorkspaceRequirements
            id={`${requirementsId}-checkouts`}
            requirements={checkoutSummaries}
          />
        )}
      </Ariakit.MenuProvider>
      {onlyEnvironment != null && workspace.mode !== 'without_attached' && (
        <GitContext
          localize={localize}
          target={onlyEnvironment}
          disabled={buttonDisabled}
          locked={workspace.locked}
          onSelect={selectWorkspace}
        />
      )}
      {additionalWorkspaces}
    </div>,
  );
}
