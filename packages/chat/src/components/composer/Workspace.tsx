import { Fragment, useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import {
  MAX_ADDITIONAL_CODE_WORKSPACES,
  isCodeWorkspaceCheckoutAvailable,
  isLinkedWorktreeRoutingAllowed,
} from 'librechat-data-provider';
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
import type {
  TConversation,
  TPublicCodeEnvironment,
  CodeWorkspaceDescriptor,
  CodeWorkspaceSelection,
  TCodeEnvironmentStatusResponse,
} from 'librechat-data-provider';
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';
import type { LucideIcon } from 'lucide-react';
import type {
  CodeWorkspaceState,
  CodeWorkspaceTransition,
  CodeWorkspaceEnvironmentResult,
} from '../../core';
import { reconcileDraftWorkspaceCheckout } from '../../core/code/workspace';
import { isDeniedError } from '../../react/retry';
import { composerChipClasses } from './chip';

export type WorkspaceLocalize = (
  phraseKey: string,
  options?: Record<string, string | number>,
) => string;

export type WorkspaceMachineQuery = {
  data?: TCodeEnvironmentStatusResponse;
  isLoading: boolean;
  isFetching?: boolean;
  error?: unknown;
  refetch: () => void;
};

/** The workspace decision the menu draws. The app computes it; this view only reads it. */
export type CodeWorkspaceMenuWorkspace = {
  visible: boolean;
  recovery?: {
    status: 'pending' | 'error';
    request: {
      conversationId: string;
      attempted: Pick<TConversation, 'codeEnvironmentMode' | 'codeWorkspaces'>;
    };
  };
  supportsEnvironmentDecisions: boolean;
  locked: boolean;
  mode?: TConversation['codeEnvironmentMode'];
  state: CodeWorkspaceState;
  canSubmit: boolean;
  environments: CodeWorkspaceEnvironmentResult[];
  machineOptions?: TPublicCodeEnvironment[];
  machineOptionGroups?: string[][];
  machineChoiceOwners?: Array<{ agentId: string; environmentIds: string[] }>;
  fixedMachineIds?: string[];
  transition?: CodeWorkspaceTransition;
  selections?: CodeWorkspaceSelection[];
  additionalWorkspaceDecision?: { conversationId: string; from: CodeWorkspaceSelection[] };
  rememberSelection: (selection: CodeWorkspaceSelection) => void;
};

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
    request: {
      conversationId: string;
      from: CodeWorkspaceSelection[];
      to: CodeWorkspaceSelection[];
    },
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

const stateLabels: Partial<Record<CodeWorkspaceState, string>> = {
  not_required: 'com_ui_code_workspace',
  loading: 'com_ui_code_workspace_loading',
  choose: 'com_ui_code_workspace_choose',
  missing: 'com_ui_code_workspace_missing',
  unavailable: 'com_ui_code_workspace_unavailable',
  unsupported: 'com_ui_code_workspace_unsupported',
  without_attached: 'com_ui_code_workspace_without_attached',
};

type CheckoutChoice = 'auto' | NonNullable<CodeWorkspaceSelection['checkout']>;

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

function describeTransition(
  transition: CodeWorkspaceTransition,
  localize: WorkspaceLocalize,
): { label: string; info: string } {
  if (transition.kind === 'detach') {
    return {
      label: localize('com_ui_code_workspace_detach'),
      info: localize('com_ui_code_workspace_detach_info'),
    };
  }
  if (transition.targets.some(({ state }) => state === 'missing')) {
    return {
      label: localize('com_ui_code_workspace_recover'),
      info: localize('com_ui_code_workspace_recover_info'),
    };
  }
  const targetNames = transition.targets
    .map(({ environment }) => environment.name ?? environment.id)
    .join(', ');
  if (transition.kind === 'attach') {
    return {
      label:
        transition.targets.length === 1
          ? localize('com_ui_code_workspace_attach_to', { 0: targetNames })
          : localize('com_ui_code_workspace_attach'),
      info: localize('com_ui_code_workspace_attach_info'),
    };
  }
  const previousNames = transition.previous.map(({ id, name }) => name ?? id).join(', ');
  let info = localize('com_ui_code_workspace_move_info', { 0: previousNames, 1: targetNames });
  if (transition.targets.length === 0 && !previousNames) {
    /** Nothing to move onto and nothing the agents dropped: the machine itself is the problem. */
    info = localize('com_ui_code_workspace_detach_prompt');
  } else if (transition.targets.length === 0) {
    info = localize('com_ui_code_workspace_move_info_removed', { 0: previousNames });
  } else if (!previousNames) {
    info = localize('com_ui_code_workspace_move_info_added', { 0: targetNames });
  }
  return {
    label:
      transition.targets.length === 1
        ? localize('com_ui_code_workspace_move_to', { 0: targetNames })
        : localize('com_ui_code_workspace_move'),
    info,
  };
}

/** A sole advertised workspace is the only valid pick, so it counts as chosen until changed. */
function chosenWorkspaceId(
  target: CodeWorkspaceEnvironmentResult,
  choices: Record<string, CodeWorkspaceSelection>,
): string | undefined {
  const choice = choices[target.environment.id];
  if (choice != null && target.workspaces.some(({ id }) => id === choice.workspaceId))
    return choice.workspaceId;
  return target.workspaces.length === 1 ? target.workspaces[0].id : undefined;
}

/** Names that more than one entry uses, so those entries need another detail to read apart. */
function repeatedNames(names: string[]): Set<string> {
  return new Set(names.filter((name, index) => names.indexOf(name) !== index));
}

/** Machines whose display name another known machine shares; their id tells them apart. */
function ambiguousMachines(machines: Pick<TPublicCodeEnvironment, 'id' | 'name'>[]): Set<string> {
  const repeated = repeatedNames(machines.map(({ id, name }) => name ?? id));
  return new Set(
    machines.flatMap(({ id, name }) =>
      name != null && name !== id && repeated.has(name) ? [id] : [],
    ),
  );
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
                .filter(
                  ({ value }) =>
                    value === 'source' ||
                    (value === 'auto' && allowAutoCheckout) ||
                    (value === 'isolated' &&
                      descriptor.workspaceInstances?.includes('git_worktree')),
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
  const descriptor = target.workspaces.find(({ id }) => id === target.selected?.workspaceId);
  if (descriptor == null) return null;
  const supportsWorktree = descriptor.workspaceInstances?.includes('git_worktree') === true;
  const checkout = target.selected?.checkout;
  const checkoutSelectionAllowed =
    target.environment.configSchema?.workspaces?.allowCheckoutSelection === true;
  /** The registered checkout needs no worker capability, so a workspace without worktrees still
   *  lets the reader override Auto with it; only the isolated option depends on support. */
  const checkoutEditable = !locked && checkoutSelectionAllowed;
  const usesIsolation = checkout !== 'source' && supportsWorktree;
  const showLinkedWorktrees =
    !usesIsolation &&
    descriptor.workspaceScopes?.includes('git_linked_worktree') &&
    isLinkedWorktreeRoutingAllowed(target.environment.configSchema?.workspaces?.linkedWorktrees) &&
    isCodeWorkspaceCheckoutAvailable({ checkout }, descriptor, checkoutSelectionAllowed);
  const current = checkoutModes.find(({ value }) => value === (checkout ?? 'auto'));
  const options = checkoutModes.filter(({ value }) => value !== 'isolated' || supportsWorktree);
  const chooseCheckout = (choice: CheckoutChoice) => {
    if (target.selected == null || !checkoutEditable || disabled) return;
    const { checkout: _previous, ...selection } = target.selected;
    onSelect?.(choice === 'auto' ? selection : { ...selection, checkout: choice }, false);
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

function sessionNames(workspaces: CodeWorkspaceDescriptor[]): Map<string, string> {
  const label = (item: CodeWorkspaceDescriptor) => item.environment?.repo ?? item.name ?? item.id;
  const counts = new Map<string, number>();
  for (const item of workspaces) {
    const value = label(item);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return new Map(
    workspaces.map((item) => {
      const value = label(item);
      return [item.id, (counts.get(value) ?? 0) > 1 ? `${value} (${item.id})` : value];
    }),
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
  const machine = workspace.machineOptions?.find(
    ({ id }) =>
      id === machineId && !workspace.environments.some(({ environment }) => environment.id === id),
  );
  const machineQuery = useMachineStatus(
    machine?.id ?? null,
    isOpen && machine != null && !workspace.locked,
  );
  const machineStatus = machineQuery.data;
  const machineReady =
    machine != null &&
    machineStatus?.environmentId === machine.id &&
    machineStatus.status === 'ready' &&
    machineStatus.workspaces != null &&
    machineStatus.operations != null;
  const [moveDraft, setMoveDraft] = useState<{
    conversationId: string;
    workspaces: Record<string, CodeWorkspaceSelection>;
  } | null>(null);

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
  const environmentIds = new Set(workspace.environments.map(({ environment }) => environment.id));
  const selectWorkspace = (selection: CodeWorkspaceSelection, inheritCheckout = true) => {
    if (disabled || workspace.locked) return;
    const target = workspace.environments.find(
      ({ environment }) => environment.id === selection.environmentId,
    );
    selection = reconcileDraftWorkspaceCheckout(selection, target, inheritCheckout);
    workspace.rememberSelection(selection);
    const replacedIds = new Set(
      workspace.machineOptionGroups?.filter((ids) => ids.includes(selection.environmentId)).flat(),
    );
    const owners = workspace.machineChoiceOwners
      ?.filter(({ environmentIds }) => environmentIds.includes(selection.environmentId))
      .map(({ agentId }) => agentId);
    setConversation((current) => {
      if (current == null) return current;
      const retained = (current.codeWorkspaces ?? workspace.selections ?? []).flatMap(
        ({ agentIds, ...existing }) => {
          if (
            !environmentIds.has(existing.environmentId) ||
            existing.environmentId === selection.environmentId
          )
            return [];
          const remaining = agentIds?.filter((id) => !owners?.includes(id));
          const fixed = workspace.fixedMachineIds?.includes(existing.environmentId);
          if (
            !fixed &&
            (agentIds == null ? replacedIds.has(existing.environmentId) : remaining?.length === 0)
          )
            return [];
          return [{ ...existing, ...(remaining?.length ? { agentIds: remaining } : {}) }];
        },
      );
      return {
        ...current,
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [
          ...retained,
          { ...selection, ...(owners?.length ? { agentIds: owners } : {}) },
        ].sort((a, b) => a.environmentId.localeCompare(b.environmentId)),
      };
    });
  };
  const selectWithoutAttached = () => {
    if (disabled || workspace.locked) return;
    setConversation((current) =>
      current == null
        ? current
        : {
            ...current,
            codeEnvironmentMode: 'without_attached',
            codeWorkspaces: undefined,
          },
    );
  };
  const transitionText = transition == null ? null : describeTransition(transition, localize);
  /** Choices belong to the chat they were made in; another transitionable chat starts undecided. */
  const moveChoices =
    transition != null && moveDraft?.conversationId === transition.conversationId
      ? moveDraft.workspaces
      : {};
  /** Every target needs a workspace, so the whole transition lands in one validated write. */
  const chosenTargets =
    transition?.targets.flatMap((target) => {
      const workspaceId = chosenWorkspaceId(target, moveChoices);
      const previous = transition.from?.filter(
        ({ environmentId, agentIds }) =>
          environmentId === target.environment.id ||
          agentIds?.some((id) => target.selectionOwners?.includes(id)),
      );
      const priorModes = new Set(
        (previous?.length ? previous : (transition.from ?? [])).map(({ checkout }) => checkout),
      );
      const inheritedCheckout = priorModes.size === 1 ? [...priorModes][0] : undefined;
      /** A mixed predecessor decision requires a deliberate mode, never an automatic fallback. */
      return workspaceId == null ||
        (priorModes.size > 1 && moveChoices[target.environment.id]?.checkout == null)
        ? []
        : [
            {
              environmentId: target.environment.id,
              workspaceId,
              checkout: moveChoices[target.environment.id]?.checkout ?? inheritedCheckout,
              ...(target.selectionOwners?.length ? { agentIds: target.selectionOwners } : {}),
            },
          ];
    }) ?? [];
  /** A transition replaces the whole decision, so an empty target set is the detach and gets its
   *  own item: this one only confirms a decision that still names at least one workspace. */
  const proposed = transition == null ? [] : [...transition.retained, ...chosenTargets];
  const offersMove =
    transition != null &&
    transition.kind !== 'detach' &&
    (transition.targets.length > 0 || transition.retained.length > 0);
  const moveReady =
    transition != null &&
    chosenTargets.length === transition.targets.length &&
    proposed.length > 0 &&
    chosenTargets.every((selection) => {
      const target = transition.targets.find(
        ({ environment }) => environment.id === selection.environmentId,
      );
      return isCodeWorkspaceCheckoutAvailable(
        selection,
        target?.workspaces.find(({ id }) => id === selection.workspaceId),
        target?.environment.configSchema?.workspaces?.allowCheckoutSelection === true,
      );
    });
  const applyTransition = (to: CodeWorkspaceSelection[]) => {
    if (transition == null || disabled || movePending) return;
    applyMove(
      { conversationId: transition.conversationId, from: transition.from, to },
      {
        onSuccess: () => {
          to.forEach((selection) => workspace.rememberSelection(selection));
          setMoveDraft(null);
        },
        onError: (error) => {
          showToast({ message: moveErrorMessage(error), status: 'error' });
        },
      },
    );
  };
  const confirmMove = () => {
    if (!moveReady) return;
    applyTransition(proposed);
  };
  /** An empty target set is the detach: the chat keeps its history and continues without a
   *  workspace, instead of waiting on a machine it cannot reach. */
  const confirmDetach = () => applyTransition([]);
  const onlyEnvironment = workspace.environments.length === 1 ? workspace.environments[0] : null;
  const onlyDescriptor = onlyEnvironment?.workspaces.find(
    ({ id }) => id === onlyEnvironment.selected?.workspaceId,
  );
  const labelKey = stateLabels[workspace.state];
  let label =
    workspace.state === 'without_attached'
      ? localize('com_ui_code_workspace_without_attached')
      : (onlyDescriptor?.name ?? onlyDescriptor?.id);
  if (label == null && workspace.state === 'ready') {
    label = localize('com_ui_code_workspaces_selected', {
      0: workspace.selections?.length ?? 0,
    });
  } else if (label == null) {
    label = labelKey ? localize(labelKey) : localize('com_ui_code_workspace_choose');
  }
  const checkoutSummaries = workspace.environments.flatMap(
    ({ environment, selected, workspaces }) => {
      if (selected?.checkout == null) return [];
      const descriptor = workspaces.find(({ id }) => id === selected.workspaceId);
      return [
        `${environment.name ?? environment.id} · ${descriptor?.name ?? selected.workspaceId} · ${localize(selected.checkout === 'isolated' ? 'com_ui_code_checkout_isolated' : 'com_ui_code_checkout_source')}`,
      ];
    },
  );
  const Icon =
    workspace.mode === 'without_attached' ||
    workspace.state === 'missing' ||
    workspace.state === 'unavailable'
      ? FolderX
      : Folder;
  const pendingRequirements =
    workspace.state === 'without_attached'
      ? []
      : workspace.environments.flatMap(({ environment, state, requiredBy }) => {
          if (state === 'ready' || !requiredBy?.length) return [];
          const agents = requiredBy.map(({ id, name }) => name || id).join(', ');
          return [
            state === 'choose'
              ? localize('com_ui_code_workspace_required_for', {
                  0: agents,
                  1: environment.name ?? environment.id,
                })
              : localize('com_ui_code_workspace_agent_status', {
                  0: agents,
                  1: environment.name ?? environment.id,
                  2: localize(stateLabels[state] ?? 'com_ui_code_workspace_unavailable'),
                }),
          ];
        });
  const requirements =
    pendingRequirements.length === 0 && workspace.state === 'choose' && !workspace.canSubmit
      ? [localize('com_ui_code_workspace_graph_selection_conflict')]
      : pendingRequirements;
  if (
    requirements.length > 0 &&
    new Set(
      workspace.environments.flatMap(({ requiredBy }) => requiredBy?.map(({ id }) => id) ?? []),
    ).size > 1
  ) {
    requirements.unshift(localize('com_ui_code_workspace_graph_requirement'));
  }
  const draftAttachments =
    workspace.locked || workspace.mode !== 'attached'
      ? []
      : workspace.environments.flatMap(({ selected, workspaces }) => {
          if (!selected?.additionalWorkspaceIds?.length) return [];
          const names = sessionNames(workspaces);
          return [
            localize('com_ui_code_workspace_draft_attachments', {
              0: selected.additionalWorkspaceIds.map((id) => names.get(id) ?? id).join(', '),
            }),
          ];
        });
  const details = [...requirements, ...checkoutSummaries, ...draftAttachments];
  const description = details.join(' ');

  const decision = workspace.additionalWorkspaceDecision;
  const toggle = (stored: CodeWorkspaceSelection, id: string) => {
    if (decision == null) return;
    const attached = stored.additionalWorkspaceIds ?? [];
    if (disabled || movePending) return;
    const next = attached.includes(id)
      ? attached.filter((value) => value !== id)
      : [...attached, id];
    if (next.length > MAX_ADDITIONAL_CODE_WORKSPACES) return;
    const { additionalWorkspaceIds: _previous, ...primary } = stored;
    applyMove(
      {
        ...decision,
        to: decision.from.map((item) =>
          item === stored
            ? { ...primary, ...(next.length ? { additionalWorkspaceIds: next } : {}) }
            : item,
        ),
      },
      {
        onSuccess: () => undefined,
        onError: (error) => showToast({ message: moveErrorMessage(error), status: 'error' }),
      },
    );
  };

  const additionalWorkspaces =
    decision == null
      ? null
      : workspace.environments.map(({ environment, selected, workspaces, state }) => {
          const stored = decision.from.find(
            ({ environmentId }) => environmentId === environment.id,
          );
          if (
            state !== 'ready' ||
            !stored ||
            stored.workspaceId !== selected?.workspaceId ||
            !environment.configSchema?.workspaces?.allowAdditionalWorkspaces
          ) {
            return null;
          }
          const attached = stored.additionalWorkspaceIds ?? [];
          const choices = workspaces.filter(
            (item) =>
              item.id !== stored.workspaceId &&
              (attached.includes(item.id) ||
                isCodeWorkspaceCheckoutAvailable(
                  stored,
                  item,
                  environment.configSchema?.workspaces?.allowCheckoutSelection === true,
                )),
          );
          const names =
            session == null
              ? new Map(choices.map(({ id, name }) => [id, name ?? id]))
              : sessionNames(workspaces);
          const ids =
            session == null
              ? [...new Set([...choices.map(({ id }) => id), ...attached])]
              : choices.filter(({ id }) => !attached.includes(id)).map(({ id }) => id);
          if (!ids.length) return null;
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
          const canDetach =
            target?.state === 'ready' &&
            target.environment.configSchema?.workspaces?.allowAdditionalWorkspaces === true &&
            target.selected?.workspaceId === selection.workspaceId &&
            stored?.workspaceId === selection.workspaceId;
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
  /** Only a move renames the control, because it replaces the machine the chat already runs on.
   *  Attaching and detaching keep naming the current state, which is what their menu changes. */
  const renamesForMove = transition?.kind === 'move' && offersMove && transitionText != null;
  const ButtonIcon = renamesForMove ? FolderSync : Icon;
  const ConfirmIcon = transition?.kind === 'attach' ? Folder : FolderSync;
  let buttonLabel = renamesForMove ? transitionText.label : label;
  if (session != null && transition?.kind === 'detach' && workspace.state === 'ready') {
    buttonLabel = localize('com_ui_session_workspace_options');
  }
  const machines = new Map(
    workspace.environments.map(({ environment }) => [environment.id, environment]),
  );
  workspace.machineOptions?.forEach((candidate) => machines.set(candidate.id, candidate));
  /** Every machine the reader can meet here, so one keeps the same label in each list. */
  const ambiguous = ambiguousMachines([
    ...machines.values(),
    ...(transition?.targets
      .map(({ environment }) => environment)
      .filter(({ id }) => !machines.has(id)) ?? []),
  ]);
  const showMachinePicker = !workspace.locked && machines.size > 0;
  const machineLabel =
    workspace.mode === 'without_attached' || workspace.environments.length === 0
      ? localize('com_ui_code_machine_choose')
      : (onlyEnvironment?.environment.name ??
        onlyEnvironment?.environment.id ??
        localize('com_ui_code_machines_selected', { 0: workspace.environments.length }));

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
                    setMoveDraft({
                      conversationId: transition.conversationId,
                      workspaces: {
                        ...moveChoices,
                        [selection.environmentId]: {
                          ...selection,
                          checkout:
                            selection.checkout ??
                            chosenTargets.find(
                              ({ environmentId }) => environmentId === selection.environmentId,
                            )?.checkout,
                        },
                      },
                    })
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
