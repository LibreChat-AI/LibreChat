import { MAX_ADDITIONAL_CODE_WORKSPACES } from 'librechat-data-provider';
import type {
  TConversation,
  TPublicCodeEnvironment,
  CodeWorkspaceDescriptor,
  CodeWorkspaceSelection,
  TCodeEnvironmentStatusResponse,
} from 'librechat-data-provider';
import type { CodeWorkspaceEnvironmentResult, CodeWorkspaceTransition } from '../../../core';
import {
  sessionNames,
  repeatedNames,
  ambiguousMachines,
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
} from '../places';

const localize = (key: string, values?: Record<string, string | number>) =>
  values
    ? `${key}(${Object.entries(values)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(',')})`
    : key;

const env = (
  id: string,
  overrides: Partial<TPublicCodeEnvironment> = {},
): TPublicCodeEnvironment => ({
  id,
  name: id,
  type: 'attached',
  ...overrides,
});

const ws = (
  id: string,
  overrides: Partial<CodeWorkspaceDescriptor> = {},
): CodeWorkspaceDescriptor => ({
  id,
  name: id,
  ...overrides,
});

const envResult = (
  id: string,
  overrides: Partial<CodeWorkspaceEnvironmentResult> = {},
): CodeWorkspaceEnvironmentResult => ({
  environment: overrides.environment ?? env(id),
  state: 'ready',
  workspaces: [ws('ws-a', { name: 'App' })],
  ...overrides,
});

const transitionOf = (
  overrides: Partial<CodeWorkspaceTransition> = {},
): CodeWorkspaceTransition => ({
  kind: 'move',
  conversationId: 'conv-1',
  from: [],
  previous: [],
  retained: [],
  targets: [],
  detachable: true,
  ...overrides,
});

const draft = {
  conversationId: 'new',
  endpoint: 'agents',
  agent_id: 'agent-1',
  title: 'New Chat',
} as TConversation;

describe('workspace menu rules (places)', () => {
  describe('draft selections and checkout reconciliation', () => {
    it('returns null unchanged when no draft conversation exists', () => {
      const target = envResult('vm-a');
      expect(
        nextAttachedConversation(
          null,
          { environments: [target] },
          { environmentId: 'vm-a', workspaceId: 'ws-a' },
        ),
      ).toBeNull();
      expect(nextWithoutAttachedConversation(null)).toBeNull();
    });

    it('writes exact attached selection and clears selections on without_attached', () => {
      const attached = nextAttachedConversation(
        draft,
        { environments: [envResult('vm-a')] },
        { environmentId: 'vm-a', workspaceId: 'ws-a', checkout: 'isolated' },
      );
      expect(attached).toEqual({
        ...draft,
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [{ environmentId: 'vm-a', workspaceId: 'ws-a', checkout: 'isolated' }],
      });
      expect(nextWithoutAttachedConversation(attached)).toEqual({
        ...draft,
        codeEnvironmentMode: 'without_attached',
        codeWorkspaces: undefined,
      });
    });

    it('replaces competing option-group machines, retains fixed machines and unaffected owners, and sorts by environmentId', () => {
      const current = {
        ...draft,
        codeEnvironmentMode: 'attached' as const,
        codeWorkspaces: [
          { environmentId: 'env-z-stale', workspaceId: 'stale-ws' },
          { environmentId: 'env-fixed', workspaceId: 'fixed-ws', agentIds: ['agent-a'] },
          { environmentId: 'env-b', workspaceId: 'ws-b', agentIds: ['agent-a', 'agent-other'] },
        ],
      };
      const next = nextAttachedConversation(
        current,
        {
          environments: [envResult('env-a'), envResult('env-b'), envResult('env-fixed')],
          machineOptionGroups: [['env-a', 'env-b']],
          machineChoiceOwners: [{ agentId: 'agent-a', environmentIds: ['env-a', 'env-b'] }],
          fixedMachineIds: ['env-fixed'],
        },
        { environmentId: 'env-a', workspaceId: 'ws-a' },
      );
      expect(next?.codeWorkspaces).toEqual([
        { environmentId: 'env-a', workspaceId: 'ws-a', agentIds: ['agent-a'] },
        { environmentId: 'env-b', workspaceId: 'ws-b', agentIds: ['agent-other'] },
        { environmentId: 'env-fixed', workspaceId: 'fixed-ws' },
      ]);
    });

    it('drops a non-fixed competing machine when its last agent owner moves away', () => {
      const next = nextAttachedConversation(
        draft,
        {
          environments: [envResult('env-a'), envResult('env-b')],
          selections: [{ environmentId: 'env-b', workspaceId: 'ws-b', agentIds: ['agent-a'] }],
          machineOptionGroups: [['env-a', 'env-b']],
          machineChoiceOwners: [{ agentId: 'agent-a', environmentIds: ['env-a', 'env-b'] }],
        },
        { environmentId: 'env-a', workspaceId: 'ws-a' },
      );
      expect(next?.codeWorkspaces).toEqual([
        { environmentId: 'env-a', workspaceId: 'ws-a', agentIds: ['agent-a'] },
      ]);
    });

    it('reconciles checkout inheritance, draft additional workspaces, and auto checkout reset', () => {
      const target = envResult('vm-a', {
        environment: env('vm-a', {
          configSchema: {
            workspaces: { allowCheckoutSelection: true, allowAdditionalWorkspaces: true },
          },
        }),
        workspaces: [
          ws('ws-main', { workspaceInstances: ['git_worktree'] }),
          ws('ws-git', { workspaceInstances: ['git_worktree'] }),
          ws('ws-plain'),
        ],
        selected: {
          environmentId: 'vm-a',
          workspaceId: 'ws-main',
          checkout: 'source',
          additionalWorkspaceIds: ['ws-git', 'ws-plain'],
        },
      });
      expect(
        reconcileSelection(
          { environments: [target] },
          { environmentId: 'vm-a', workspaceId: 'ws-main', checkout: 'isolated' },
          false,
        ),
      ).toEqual({
        environmentId: 'vm-a',
        workspaceId: 'ws-main',
        checkout: 'isolated',
        additionalWorkspaceIds: ['ws-git'],
      });
      expect(
        reconcileSelection(
          { environments: [target] },
          { environmentId: 'vm-a', workspaceId: 'ws-git' },
          true,
        ),
      ).toEqual({ environmentId: 'vm-a', workspaceId: 'ws-git', checkout: 'source' });
      expect(
        buildCheckoutSelection(
          {
            environmentId: 'vm-a',
            workspaceId: 'ws-main',
            checkout: 'source',
            agentIds: ['agent-1'],
            additionalWorkspaceIds: ['ws-git'],
          },
          'auto',
        ),
      ).toEqual({
        environmentId: 'vm-a',
        workspaceId: 'ws-main',
        agentIds: ['agent-1'],
        additionalWorkspaceIds: ['ws-git'],
      });
    });
  });

  describe('sealed transitions', () => {
    it('auto-picks a sole workspace unless another valid choice overrides it', () => {
      const single = envResult('vm-a', { workspaces: [ws('only-ws')] });
      expect(chosenWorkspaceId(single, {})).toBe('only-ws');
      expect(
        chosenWorkspaceId(single, { 'vm-a': { environmentId: 'vm-a', workspaceId: 'stale' } }),
      ).toBe('only-ws');
      const multi = envResult('vm-a', { workspaces: [ws('ws-1'), ws('ws-2')] });
      expect(chosenWorkspaceId(multi, {})).toBeUndefined();
      expect(
        chosenWorkspaceId(multi, { 'vm-a': { environmentId: 'vm-a', workspaceId: 'ws-2' } }),
      ).toBe('ws-2');
    });

    it('inherits uniform prior checkout, preserves retained selections and owners, and builds move/detach requests', () => {
      const transition = transitionOf({
        from: [
          { environmentId: 'vm-kept', workspaceId: 'kept-ws', checkout: 'source' },
          { environmentId: 'vm-old', workspaceId: 'old-ws', checkout: 'source', agentIds: ['a2'] },
        ],
        previous: [{ id: 'vm-old', name: 'Old VM' }],
        retained: [{ environmentId: 'vm-kept', workspaceId: 'kept-ws', checkout: 'source' }],
        targets: [
          envResult('vm-new', {
            environment: env('vm-new', {
              configSchema: { workspaces: { allowCheckoutSelection: true } },
            }),
            workspaces: [ws('new-ws')],
            selectionOwners: ['a2'],
          }),
        ],
      });
      const plan = resolveTransitionPlan(transition, null);
      expect(plan.offersMove).toBe(true);
      expect(plan.moveReady).toBe(true);
      expect(plan.proposed).toEqual([
        { environmentId: 'vm-kept', workspaceId: 'kept-ws', checkout: 'source' },
        { environmentId: 'vm-new', workspaceId: 'new-ws', checkout: 'source', agentIds: ['a2'] },
      ]);
      expect(buildTransitionRequest(transition, plan.proposed)).toEqual({
        conversationId: 'conv-1',
        from: transition.from,
        to: plan.proposed,
      });
      expect(buildTransitionRequest(transition, [])).toEqual({
        conversationId: 'conv-1',
        from: transition.from,
        to: [],
      });
    });

    it('blocks confirmation on mixed predecessor checkouts until explicit pick, isolates drafts by chat, and rejects unsupported checkouts', () => {
      const allowEnv = env('vm-new', {
        configSchema: { workspaces: { allowCheckoutSelection: true } },
      });
      const mixed = transitionOf({
        conversationId: 'conv-mixed',
        from: [
          { environmentId: 'vm-1', workspaceId: 'ws-1', checkout: 'source' },
          { environmentId: 'vm-2', workspaceId: 'ws-2', checkout: 'isolated' },
        ],
        targets: [
          envResult('vm-new', {
            environment: allowEnv,
            workspaces: [ws('ws-git', { workspaceInstances: ['git_worktree'] }), ws('ws-plain')],
          }),
        ],
      });
      const unresolved = resolveTransitionPlan(mixed, null);
      expect(unresolved.moveReady).toBe(false);
      expect(unresolved.chosenTargets).toEqual([]);

      const staleDraft = {
        conversationId: 'other-chat',
        workspaces: {
          'vm-new': {
            environmentId: 'vm-new',
            workspaceId: 'ws-git',
            checkout: 'isolated' as const,
          },
        },
      };
      expect(resolveTransitionPlan(mixed, staleDraft).moveChoices).toEqual({});

      const unsupported = stageTransitionChoice(mixed, {}, [], {
        environmentId: 'vm-new',
        workspaceId: 'ws-plain',
        checkout: 'isolated',
      });
      expect(resolveTransitionPlan(mixed, unsupported).moveReady).toBe(false);

      const resolvedDraft = stageTransitionChoice(mixed, {}, [], {
        environmentId: 'vm-new',
        workspaceId: 'ws-git',
        checkout: 'isolated',
      });
      const resolved = resolveTransitionPlan(mixed, resolvedDraft);
      expect(resolved.moveReady).toBe(true);
      expect(resolved.proposed).toEqual([
        { environmentId: 'vm-new', workspaceId: 'ws-git', checkout: 'isolated' },
      ]);

      const switchedWs = stageTransitionChoice(
        mixed,
        resolved.moveChoices,
        resolved.chosenTargets,
        {
          environmentId: 'vm-new',
          workspaceId: 'ws-plain',
        },
      );
      expect(switchedWs.workspaces['vm-new'].checkout).toBe('isolated');
    });

    it('describes detach, recover, attach, and move transitions', () => {
      expect(describeTransition(transitionOf({ kind: 'detach' }), localize)).toEqual({
        label: 'com_ui_code_workspace_detach',
        info: 'com_ui_code_workspace_detach_info',
      });
      expect(
        describeTransition(
          transitionOf({ targets: [envResult('vm-a', { state: 'missing' })] }),
          localize,
        ).label,
      ).toBe('com_ui_code_workspace_recover');
      expect(
        describeTransition(
          transitionOf({
            kind: 'attach',
            targets: [envResult('vm-a', { environment: env('vm-a', { name: 'Laptop' }) })],
          }),
          localize,
        ).label,
      ).toBe('com_ui_code_workspace_attach_to(0=Laptop)');
      expect(describeTransition(transitionOf(), localize).info).toBe(
        'com_ui_code_workspace_detach_prompt',
      );
      expect(
        describeTransition(transitionOf({ previous: [{ id: 'old', name: 'Old' }] }), localize).info,
      ).toBe('com_ui_code_workspace_move_info_removed(0=Old)');
      expect(
        describeTransition(
          transitionOf({
            targets: [envResult('vm-a', { environment: env('vm-a', { name: 'Desk' }) })],
          }),
          localize,
        ),
      ).toEqual({
        label: 'com_ui_code_workspace_move_to(0=Desk)',
        info: 'com_ui_code_workspace_move_info_added(0=Desk)',
      });
    });
  });

  describe('additional workspaces and session rail', () => {
    it('adds, removes, and enforces MAX_ADDITIONAL_CODE_WORKSPACES without altering other environments', () => {
      const other: CodeWorkspaceSelection = { environmentId: 'vm-other', workspaceId: 'ws-other' };
      const primary: CodeWorkspaceSelection = { environmentId: 'vm-a', workspaceId: 'ws-main' };
      expect(
        buildAdditionalWorkspaceToggle(
          { conversationId: 'c1', from: [other, primary] },
          primary,
          'ws-2',
        ),
      ).toEqual({
        conversationId: 'c1',
        from: [other, primary],
        to: [other, { ...primary, additionalWorkspaceIds: ['ws-2'] }],
      });

      const atCap: CodeWorkspaceSelection = {
        ...primary,
        additionalWorkspaceIds: Array.from(
          { length: MAX_ADDITIONAL_CODE_WORKSPACES },
          (_, i) => `ws-${i}`,
        ),
      };
      expect(
        buildAdditionalWorkspaceToggle(
          { conversationId: 'c1', from: [other, atCap] },
          atCap,
          'overflow',
        ),
      ).toBeNull();
      expect(
        buildAdditionalWorkspaceToggle(
          { conversationId: 'c1', from: [other, atCap] },
          atCap,
          'ws-0',
        )?.to[1].additionalWorkspaceIds,
      ).toHaveLength(MAX_ADDITIONAL_CODE_WORKSPACES - 1);

      const one: CodeWorkspaceSelection = { ...primary, additionalWorkspaceIds: ['ws-only'] };
      const cleared = buildAdditionalWorkspaceToggle(
        { conversationId: 'c1', from: [one] },
        one,
        'ws-only',
      );
      expect(cleared?.to).toEqual([primary]);
      expect('additionalWorkspaceIds' in cleared!.to[0]).toBe(false);
    });

    it('resolves composer vs session additional workspace options and detach eligibility', () => {
      const stored: CodeWorkspaceSelection = {
        environmentId: 'vm-a',
        workspaceId: 'ws-main',
        checkout: 'isolated',
        additionalWorkspaceIds: ['ws-legacy'],
      };
      const target = envResult('vm-a', {
        environment: env('vm-a', {
          configSchema: {
            workspaces: { allowAdditionalWorkspaces: true, allowCheckoutSelection: true },
          },
        }),
        selected: stored,
        workspaces: [
          ws('ws-main', { name: 'Main', workspaceInstances: ['git_worktree'] }),
          ws('ws-git', {
            name: 'Shared',
            environment: { repo: 'org/repo', fingerprint: 'a'.repeat(64), actions: [] },
            workspaceInstances: ['git_worktree'],
          }),
          ws('ws-legacy', { name: 'Legacy' }),
          ws('ws-blocked', { name: 'Blocked' }),
        ],
      });
      const decision = { conversationId: 'c1', from: [stored] };
      expect(resolveAdditionalWorkspaceOptions(target, decision, false)?.ids).toEqual([
        'ws-git',
        'ws-legacy',
      ]);
      const sessionOpts = resolveAdditionalWorkspaceOptions(target, decision, true);
      expect(sessionOpts?.ids).toEqual(['ws-git']);
      expect(sessionOpts?.names.get('ws-git')).toBe('Shared');
      expect(canDetachSessionWorkspace(target, stored, stored)).toBe(true);
      expect(canDetachSessionWorkspace({ ...target, state: 'unavailable' }, stored, stored)).toBe(
        false,
      );
    });
  });

  describe('git context, disambiguation, summaries, and triggers', () => {
    it('resolves git context, checkout availability, and linked-worktree visibility', () => {
      const gitWs = ws('ws-1', {
        workspaceInstances: ['git_worktree'],
        workspaceScopes: ['git_linked_worktree'],
      });
      const target = envResult('vm-a', {
        environment: env('vm-a', {
          configSchema: { workspaces: { allowCheckoutSelection: true, linkedWorktrees: true } },
        }),
        workspaces: [gitWs, ws('ws-2')],
        selected: { environmentId: 'vm-a', workspaceId: 'ws-1' },
      });
      expect(resolveGitContext(target, false)).toMatchObject({
        supportsWorktree: true,
        checkoutEditable: true,
        showLinkedWorktrees: false,
        currentChoice: 'auto',
        availableChoices: ['auto', 'isolated', 'source'],
      });
      expect(
        resolveGitContext(
          {
            ...target,
            selected: { environmentId: 'vm-a', workspaceId: 'ws-1', checkout: 'source' },
          },
          true,
        ),
      ).toMatchObject({
        checkoutEditable: false,
        showLinkedWorktrees: true,
        currentChoice: 'source',
      });
      expect(availableEnvironmentCheckoutChoices(ws('ws-2'), false)).toEqual(['source']);
      expect(availableEnvironmentCheckoutChoices(gitWs, true)).toEqual([
        'auto',
        'isolated',
        'source',
      ]);
      expect(resolveGitContext({ ...target, selected: undefined }, false)).toBeNull();
    });

    it('disambiguates repeated names, machines, session repos, and resolves summaries and triggers', () => {
      expect([...repeatedNames(['App', 'API', 'App'])]).toEqual(['App']);
      expect([
        ...ambiguousMachines([
          { id: 'vm-1', name: 'Desk' },
          { id: 'vm-2', name: 'Desk' },
          { id: 'solo', name: 'solo' },
        ]),
      ]).toEqual(['vm-1', 'vm-2']);

      const names = sessionNames([
        ws('w1', { environment: { repo: 'acme/web', fingerprint: 'a'.repeat(64), actions: [] } }),
        ws('w2', { environment: { repo: 'acme/web', fingerprint: 'b'.repeat(64), actions: [] } }),
        ws('w3', { name: 'Docs' }),
      ]);
      expect(names.get('w1')).toBe('acme/web (w1)');
      expect(names.get('w3')).toBe('Docs');

      const env1 = env('vm-1', { name: 'Desk' });
      const env2 = env('vm-2', { name: 'Desk' });
      const r1 = envResult('vm-1', {
        environment: env1,
        state: 'choose',
        requiredBy: [{ id: 'a1', name: 'Coder' }],
      });
      const r2 = envResult('vm-2', {
        environment: env2,
        state: 'unavailable',
        requiredBy: [{ id: 'a2', name: 'Reviewer' }],
      });
      expect(
        findAlternateMachine({ environments: [r1], machineOptions: [env1, env2] }, 'vm-2'),
      ).toBe(env2);
      const status: TCodeEnvironmentStatusResponse = {
        environmentId: 'vm-2',
        status: 'ready',
        workspaces: [],
        operations: [],
      };
      expect(isMachineStatusReady(env2, status)).toBe(true);
      expect(isMachineStatusReady(env1, status)).toBe(false);

      const summary = resolveWorkspaceSummary(
        {
          environments: [r1, r2],
          state: 'choose',
          selections: undefined,
          mode: 'attached',
          canSubmit: false,
          locked: false,
        },
        localize,
      );
      expect(summary.requirements[0]).toBe('com_ui_code_workspace_graph_requirement');
      expect(summary.requirements).toHaveLength(3);

      const candidates = resolveMachineCandidates(
        { environments: [r1], machineOptions: [env1, env2], locked: false, mode: 'attached' },
        r1,
        localize,
      );
      expect(candidates.ambiguous.has('vm-1')).toBe(true);
      expect(candidates.machineLabel).toBe('Desk');

      expect(
        resolveTriggerState({
          transition: transitionOf({ kind: 'move', targets: [r2] }),
          offersMove: true,
          transitionText: { label: 'Move to Desk', info: 'Info' },
          label: 'App',
          session: undefined,
          workspaceState: 'relocatable',
          localize,
        }),
      ).toEqual({ renamesForMove: true, buttonLabel: 'Move to Desk' });

      expect(
        resolveTriggerState({
          transition: transitionOf({ kind: 'detach' }),
          offersMove: false,
          transitionText: { label: 'Detach', info: 'Info' },
          label: 'App',
          session: [{ environmentId: 'vm-1', workspaceId: 'ws-a' }],
          workspaceState: 'ready',
          localize,
        }),
      ).toEqual({ renamesForMove: false, buttonLabel: 'com_ui_session_workspace_options' });
    });
  });
});
