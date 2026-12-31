import {
  MAX_ADDITIONAL_CODE_WORKSPACES,
  isCodeWorkspaceCheckoutAvailable,
  isLinkedWorktreeRoutingAllowed,
} from 'librechat-data-provider';
import type {
  TConversation,
  TPublicCodeEnvironment,
  CodeWorkspaceDescriptor,
  CodeWorkspaceSelection,
  TCodeEnvironmentStatusResponse,
} from 'librechat-data-provider';
import type {
  CodeWorkspaceState,
  CodeWorkspaceTransition,
  CodeWorkspaceEnvironmentResult,
} from '../../core';
import { reconcileDraftWorkspaceCheckout } from '../../core/code/workspace';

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
  undecided?: boolean;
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

export type CheckoutChoice = 'auto' | NonNullable<CodeWorkspaceSelection['checkout']>;

export type MoveDraft = {
  conversationId: string;
  workspaces: Record<string, CodeWorkspaceSelection>;
};

export type MoveRequest = {
  conversationId: string;
  from: CodeWorkspaceSelection[];
  to: CodeWorkspaceSelection[];
};

type AdditionalDecision = NonNullable<CodeWorkspaceMenuWorkspace['additionalWorkspaceDecision']>;

export const stateLabels: Partial<Record<CodeWorkspaceState, string>> = {
  not_required: 'com_ui_code_workspace',
  loading: 'com_ui_code_workspace_loading',
  choose: 'com_ui_code_workspace_choose',
  missing: 'com_ui_code_workspace_missing',
  unavailable: 'com_ui_code_workspace_unavailable',
  unsupported: 'com_ui_code_workspace_unsupported',
  without_attached: 'com_ui_code_workspace_without_attached',
};

const CHECKOUT_CHOICES: readonly CheckoutChoice[] = ['auto', 'isolated', 'source'];

export function reconcileSelection(
  workspace: Pick<CodeWorkspaceMenuWorkspace, 'environments'>,
  selection: CodeWorkspaceSelection,
  inheritCheckout = true,
): CodeWorkspaceSelection {
  const target = workspace.environments.find(
    ({ environment }) => environment.id === selection.environmentId,
  );
  return reconcileDraftWorkspaceCheckout(selection, target, inheritCheckout);
}

/** Next draft conversation after picking a workspace on an attached machine. */
export function nextAttachedConversation(
  current: TConversation | null,
  workspace: Pick<
    CodeWorkspaceMenuWorkspace,
    | 'environments'
    | 'selections'
    | 'machineOptionGroups'
    | 'machineChoiceOwners'
    | 'fixedMachineIds'
  >,
  selection: CodeWorkspaceSelection,
): TConversation | null {
  if (current == null) return current;
  const environmentIds = new Set(workspace.environments.map(({ environment }) => environment.id));
  const replacedIds = new Set(
    workspace.machineOptionGroups?.filter((ids) => ids.includes(selection.environmentId)).flat(),
  );
  const owners = workspace.machineChoiceOwners
    ?.filter(({ environmentIds: ids }) => ids.includes(selection.environmentId))
    .map(({ agentId }) => agentId);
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
}

export function nextWithoutAttachedConversation(
  current: TConversation | null,
): TConversation | null {
  return current == null
    ? current
    : { ...current, codeEnvironmentMode: 'without_attached', codeWorkspaces: undefined };
}

export function buildCheckoutSelection(
  selected: CodeWorkspaceSelection,
  choice: CheckoutChoice,
): CodeWorkspaceSelection {
  const { checkout: _previous, ...selection } = selected;
  return choice === 'auto' ? selection : { ...selection, checkout: choice };
}

/** A sole advertised workspace is the only valid pick, so it counts as chosen until changed. */
export function chosenWorkspaceId(
  target: CodeWorkspaceEnvironmentResult,
  choices: Record<string, CodeWorkspaceSelection>,
): string | undefined {
  const choice = choices[target.environment.id];
  if (choice != null && target.workspaces.some(({ id }) => id === choice.workspaceId))
    return choice.workspaceId;
  return target.workspaces.length === 1 ? target.workspaces[0].id : undefined;
}

export function resolveTransitionPlan(
  transition: CodeWorkspaceTransition | undefined,
  moveDraft: MoveDraft | null,
): {
  moveChoices: Record<string, CodeWorkspaceSelection>;
  chosenTargets: CodeWorkspaceSelection[];
  proposed: CodeWorkspaceSelection[];
  offersMove: boolean;
  moveReady: boolean;
} {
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
  return { moveChoices, chosenTargets, proposed, offersMove, moveReady };
}

export function stageTransitionChoice(
  transition: Pick<CodeWorkspaceTransition, 'conversationId'>,
  moveChoices: Record<string, CodeWorkspaceSelection>,
  chosenTargets: readonly CodeWorkspaceSelection[],
  selection: CodeWorkspaceSelection,
): MoveDraft {
  return {
    conversationId: transition.conversationId,
    workspaces: {
      ...moveChoices,
      [selection.environmentId]: {
        ...selection,
        checkout:
          selection.checkout ??
          chosenTargets.find(({ environmentId }) => environmentId === selection.environmentId)
            ?.checkout,
      },
    },
  };
}

export function buildTransitionRequest(
  transition: Pick<CodeWorkspaceTransition, 'conversationId' | 'from'>,
  to: CodeWorkspaceSelection[],
): MoveRequest {
  return { conversationId: transition.conversationId, from: transition.from, to };
}

export function buildAdditionalWorkspaceToggle(
  decision: AdditionalDecision,
  stored: CodeWorkspaceSelection,
  id: string,
): MoveRequest | null {
  const attached = stored.additionalWorkspaceIds ?? [];
  const next = attached.includes(id) ? attached.filter((value) => value !== id) : [...attached, id];
  if (next.length > MAX_ADDITIONAL_CODE_WORKSPACES) return null;
  const { additionalWorkspaceIds: _previous, ...primary } = stored;
  return {
    ...decision,
    to: decision.from.map((item) =>
      item === stored
        ? { ...primary, ...(next.length ? { additionalWorkspaceIds: next } : {}) }
        : item,
    ),
  };
}

export function resolveAdditionalWorkspaceOptions(
  result: CodeWorkspaceEnvironmentResult,
  decision: AdditionalDecision,
  isSession: boolean,
): {
  stored: CodeWorkspaceSelection;
  attached: string[];
  names: Map<string, string>;
  ids: string[];
} | null {
  const { environment, selected, workspaces, state } = result;
  const stored = decision.from.find(({ environmentId }) => environmentId === environment.id);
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
  const names = sessionNames(workspaces, (item) => item.name ?? item.id);
  const ids = isSession
    ? choices.filter(({ id }) => !attached.includes(id)).map(({ id }) => id)
    : [...new Set([...choices.map(({ id }) => id), ...attached])];
  return ids.length ? { stored, attached, names, ids } : null;
}

export function canDetachSessionWorkspace(
  target: CodeWorkspaceEnvironmentResult | undefined,
  selection: CodeWorkspaceSelection,
  stored: CodeWorkspaceSelection | undefined,
): boolean {
  return (
    target?.state === 'ready' &&
    target.environment.configSchema?.workspaces?.allowAdditionalWorkspaces === true &&
    target.selected?.workspaceId === selection.workspaceId &&
    stored?.workspaceId === selection.workspaceId
  );
}

export function availableEnvironmentCheckoutChoices(
  descriptor: Pick<CodeWorkspaceDescriptor, 'workspaceInstances'>,
  allowAutoCheckout: boolean,
): CheckoutChoice[] {
  return CHECKOUT_CHOICES.filter(
    (value) =>
      value === 'source' ||
      (value === 'auto' && allowAutoCheckout) ||
      (value === 'isolated' && descriptor.workspaceInstances?.includes('git_worktree') === true),
  );
}

export function resolveGitContext(
  target: CodeWorkspaceEnvironmentResult,
  locked: boolean,
): {
  descriptor: CodeWorkspaceDescriptor;
  supportsWorktree: boolean;
  checkout: CodeWorkspaceSelection['checkout'];
  checkoutEditable: boolean;
  showLinkedWorktrees: boolean;
  currentChoice: CheckoutChoice;
  availableChoices: CheckoutChoice[];
} | null {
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
    descriptor.workspaceScopes?.includes('git_linked_worktree') === true &&
    isLinkedWorktreeRoutingAllowed(target.environment.configSchema?.workspaces?.linkedWorktrees) &&
    isCodeWorkspaceCheckoutAvailable({ checkout }, descriptor, checkoutSelectionAllowed);
  const currentChoice: CheckoutChoice = checkout ?? 'auto';
  const availableChoices = CHECKOUT_CHOICES.filter(
    (value) => value !== 'isolated' || supportsWorktree,
  );
  return {
    descriptor,
    supportsWorktree,
    checkout,
    checkoutEditable,
    showLinkedWorktrees,
    currentChoice,
    availableChoices,
  };
}

/** Names that more than one entry uses, so those entries need another detail to read apart. */
export function repeatedNames(names: string[]): Set<string> {
  return new Set(names.filter((name, index) => names.indexOf(name) !== index));
}

/** Machines whose display name another known machine shares; their id tells them apart. */
export function ambiguousMachines(
  machines: Pick<TPublicCodeEnvironment, 'id' | 'name'>[],
): Set<string> {
  const repeated = repeatedNames(machines.map(({ id, name }) => name ?? id));
  return new Set(
    machines.flatMap(({ id, name }) =>
      name != null && name !== id && repeated.has(name) ? [id] : [],
    ),
  );
}

export function sessionNames(
  workspaces: CodeWorkspaceDescriptor[],
  label: (item: CodeWorkspaceDescriptor) => string = (item) =>
    item.environment?.repo ?? item.name ?? item.id,
): Map<string, string> {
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

export function describeTransition(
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

export function findAlternateMachine(
  workspace: Pick<CodeWorkspaceMenuWorkspace, 'machineOptions' | 'environments'>,
  machineId: string | null,
): TPublicCodeEnvironment | undefined {
  return workspace.machineOptions?.find(
    ({ id }) =>
      id === machineId && !workspace.environments.some(({ environment }) => environment.id === id),
  );
}

export function isMachineStatusReady(
  machine: TPublicCodeEnvironment | undefined,
  status: TCodeEnvironmentStatusResponse | undefined,
): boolean {
  return (
    machine != null &&
    status?.environmentId === machine.id &&
    status.status === 'ready' &&
    status.workspaces != null &&
    status.operations != null
  );
}

export function resolveWorkspaceSummary(
  workspace: Pick<
    CodeWorkspaceMenuWorkspace,
    'environments' | 'state' | 'selections' | 'mode' | 'canSubmit' | 'locked'
  >,
  localize: WorkspaceLocalize,
): {
  onlyEnvironment: CodeWorkspaceEnvironmentResult | null;
  label: string;
  checkoutSummaries: string[];
  requirements: string[];
  details: string[];
  description: string;
} {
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
    label = localize('com_ui_code_workspaces_selected', { 0: workspace.selections?.length ?? 0 });
  } else if (label == null) {
    label = labelKey ? localize(labelKey) : localize('com_ui_code_workspace_choose');
  }
  const checkoutSummaries = workspace.environments.flatMap(
    ({ environment, selected, workspaces }) => {
      if (selected?.checkout == null) return [];
      const descriptor = workspaces.find(({ id }) => id === selected.workspaceId);
      return [
        `${environment.name ?? environment.id}, ${descriptor?.name ?? selected.workspaceId}, ${localize(selected.checkout === 'isolated' ? 'com_ui_code_checkout_isolated' : 'com_ui_code_checkout_source')}`,
      ];
    },
  );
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
  return {
    onlyEnvironment,
    label,
    checkoutSummaries,
    requirements,
    details,
    description: details.join(' '),
  };
}

export function resolveMachineCandidates(
  workspace: Pick<
    CodeWorkspaceMenuWorkspace,
    'environments' | 'machineOptions' | 'locked' | 'mode' | 'transition'
  >,
  onlyEnvironment: CodeWorkspaceEnvironmentResult | null,
  localize: WorkspaceLocalize,
): {
  environmentIds: Set<string>;
  machines: Map<string, TPublicCodeEnvironment>;
  ambiguous: Set<string>;
  showMachinePicker: boolean;
  machineLabel: string;
} {
  const environmentIds = new Set(workspace.environments.map(({ environment }) => environment.id));
  const machines = new Map(
    workspace.environments.map(({ environment }) => [environment.id, environment]),
  );
  workspace.machineOptions?.forEach((candidate) => machines.set(candidate.id, candidate));
  /** Every machine the reader can meet here, so one keeps the same label in each list. */
  const ambiguous = ambiguousMachines([
    ...machines.values(),
    ...(workspace.transition?.targets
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
  return { environmentIds, machines, ambiguous, showMachinePicker, machineLabel };
}

export function resolveTriggerState({
  transition,
  offersMove,
  transitionText,
  label,
  session,
  workspaceState,
  localize,
}: {
  transition: CodeWorkspaceTransition | undefined;
  offersMove: boolean;
  transitionText: { label: string; info: string } | null;
  label: string;
  session: CodeWorkspaceSelection[] | undefined;
  workspaceState: CodeWorkspaceState;
  localize: WorkspaceLocalize;
}): { renamesForMove: boolean; buttonLabel: string } {
  /** Only a move renames the control, because it replaces the machine the chat already runs on.
   *  Attaching and detaching keep naming the current state, which is what their menu changes. */
  const renamesForMove = transition?.kind === 'move' && offersMove && transitionText != null;
  let buttonLabel = renamesForMove ? transitionText.label : label;
  if (session != null && transition?.kind === 'detach' && workspaceState === 'ready') {
    buttonLabel = localize('com_ui_session_workspace_options');
  }
  return { renamesForMove, buttonLabel };
}
