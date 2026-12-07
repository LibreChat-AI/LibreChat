import { memo, useCallback, useEffect, useRef, useMemo, useState } from 'react';
import { atom, useAtom } from 'jotai';
import { EarthIcon } from 'lucide-react';
import { ControlCombobox } from '@librechat/client';
import { useFormContext, Controller } from 'react-hook-form';
import {
  AgentCapabilities,
  normalizeAgentSelectorLimit,
  defaultAgentFormValues,
} from 'librechat-data-provider';
import type { Agent, AgentCreateParams, StatefulCodeEnvironment } from 'librechat-data-provider';
import type { UseMutationResult, QueryObserverResult } from '@tanstack/react-query';
import type { TAgentCapabilities, AgentForm } from '~/common';
import { cn, createProviderOption, processAgentOption, getDefaultAgentFormValues } from '~/utils';
import { useListAgentsQuery, useGetStartupConfig } from '~/data-provider';
import { useLocalize, useAgentDefaultPermissionLevel } from '~/hooks';
import OfficialAgentIcon from '~/components/Agents/OfficialAgentIcon';
import MineFilterToggle from '~/components/Agents/MineFilterToggle';
import { mergeDirtyToolsWithServerActions } from './agentTools';

const keys = new Set(Object.keys(defaultAgentFormValues));

/** Dropdown cap: 480px tall; the unsearched list cap comes from
 * `interface.agentSelectorLimit` (default 10), and the search field covers
 * agents past the cut. */
const SELECTOR_MAX_HEIGHT = 480;

function AgentSelect({
  agentQuery,
  selectedAgentId = null,
  setCurrentAgentId,
  createMutation,
  defaultStatefulCodeEnvironment,
  formReady = true,
  routed = false,
}: {
  selectedAgentId: string | null;
  agentQuery: QueryObserverResult<Agent>;
  setCurrentAgentId: React.Dispatch<React.SetStateAction<string | undefined>>;
  createMutation: UseMutationResult<Agent, Error, AgentCreateParams>;
  defaultStatefulCodeEnvironment: StatefulCodeEnvironment;
  /** Editors hydrate only once the expanded configuration is available. */
  formReady?: boolean;
  /** The route picked the agent, by id, from a list that may hold agents the viewer can only
   *  see. This switcher lists the ones it may edit, so it must not drop the routed agent for
   *  being absent from that narrower list. */
  routed?: boolean;
}) {
  const localize = useLocalize();
  const mineAtom = useMemo(() => atom(false), []);
  const [mine, setMine] = useAtom(mineAtom);
  const [mounted, setMounted] = useState(false);
  const lastSelectedAgent = useRef<string | null>(null);
  const loadedAgent = useRef<string>();
  const {
    control,
    getValues,
    reset,
    setValue,
    /** Subscribing dirtyFields is required for reset({ keepDirtyValues: true })
     * to preserve edits when an action mutation refreshes the agent query. */
    formState: { dirtyFields },
  } = useFormContext();
  const dirtyFieldsRef = useRef(dirtyFields);
  dirtyFieldsRef.current = dirtyFields;
  const permissionLevel = useAgentDefaultPermissionLevel();
  const { data: startupConfig } = useGetStartupConfig();
  const selectorLimit = normalizeAgentSelectorLimit(startupConfig?.interface?.agentSelectorLimit);

  const { data: listedAgents = null } = useListAgentsQuery(
    { requiredPermission: permissionLevel, ...(mine ? { mine: 1 as const } : {}) },
    {
      select: (res) =>
        res.data.map((agent) =>
          processAgentOption({
            agent: {
              ...agent,
              name: agent.name || agent.id,
            },
          }),
        ),
    },
  );
  const agents = useMemo(() => {
    const currentAgent = agentQuery.data;
    if (
      !mine ||
      !currentAgent ||
      currentAgent.id !== selectedAgentId ||
      listedAgents?.some((agent) => agent.id === selectedAgentId)
    ) {
      return listedAgents;
    }
    return [
      ...(listedAgents ?? []),
      processAgentOption({
        agent: { ...currentAgent, name: currentAgent.name || currentAgent.id },
      }),
    ];
  }, [listedAgents, mine, agentQuery.data, selectedAgentId]);
  const selectedOfficialAgent =
    agents?.find((agent) => agent.id === selectedAgentId)?.is_official === true;

  const resetAgentForm = useCallback(
    (fullAgent: Agent, preserveDirtyValues = false) => {
      const isGlobal = fullAgent.isPublic ?? false;
      const update = {
        ...fullAgent,
        provider: createProviderOption(fullAgent.provider),
        label: fullAgent.name ?? '',
        value: fullAgent.id || '',
        icon: isGlobal ? <EarthIcon className="icon-lg text-status-success" /> : null,
      };

      const capabilities: TAgentCapabilities = {
        [AgentCapabilities.web_search]: false,
        [AgentCapabilities.file_search]: false,
        [AgentCapabilities.execute_code]: false,
        [AgentCapabilities.memory]: false,
        [AgentCapabilities.end_after_tools]: false,
        [AgentCapabilities.hide_sequential_outputs]: false,
        [AgentCapabilities.stateful_code_sessions]: false,
      };

      const agentTools: string[] = [];
      (fullAgent.tools ?? []).forEach((tool) => {
        if (capabilities[tool] !== undefined) {
          capabilities[tool] = true;
          return;
        }

        agentTools.push(tool);
      });

      const instructionsPrompt = fullAgent.instructionsPrompt ?? null;

      const formValues: Partial<AgentForm & TAgentCapabilities> = {
        ...capabilities,
        agent: update,
        model: update.model,
        tools: agentTools,
        // Ensure the category is properly set for the form
        category: fullAgent.category || 'general',
        // Make sure support_contact is properly loaded
        support_contact: fullAgent.support_contact,
        conversation_starters: fullAgent.conversation_starters ?? [],
        conversation_starter_draft: '',
        avatar_file: null,
        avatar_preview: fullAgent.avatar?.filepath ?? '',
        avatar_action: null,
        stateful_code_environment: fullAgent.stateful_code_environment ?? 'user',
        code_environment_id: fullAgent.code_environment_id,
        code_environment_ids: fullAgent.code_environment_ids ?? [],
        repositoryInstructions: fullAgent.repositoryInstructions,
        code_workspace_id: fullAgent.code_workspace_id,
        code_additional_workspace_ids: fullAgent.code_additional_workspace_ids,
        git_identity: fullAgent.git_identity,
        instructionsSource: instructionsPrompt == null ? 'inline' : 'prompt',
        instructionsPrompt,
      };

      Object.entries(fullAgent).forEach(([name, value]) => {
        if (name === 'model_parameters') {
          formValues[name] = value;
          return;
        }

        if (capabilities[name] !== undefined) {
          formValues[name] = value;
          return;
        }

        if (
          name === 'agent_ids' &&
          Array.isArray(value) &&
          value.every((item) => typeof item === 'string')
        ) {
          formValues[name] = value;
          return;
        }

        if (
          name === 'skills' &&
          Array.isArray(value) &&
          value.every((item) => typeof item === 'string')
        ) {
          formValues[name] = value;
          return;
        }

        if (name === 'skills_enabled' && typeof value === 'boolean') {
          formValues[name] = value;
          return;
        }

        if (name === 'edges' && Array.isArray(value)) {
          formValues[name] = value;
          return;
        }

        if (name === 'subagents' && typeof value === 'object' && value !== null) {
          formValues[name] = value;
          return;
        }

        if (name === 'tool_options' && typeof value === 'object' && value !== null) {
          formValues[name] = value;
          return;
        }

        if (!keys.has(name)) {
          return;
        }

        if (name === 'recursion_limit' && typeof value === 'number') {
          formValues[name] = value;
          return;
        }

        if (typeof value !== 'number' && typeof value !== 'object') {
          formValues[name] = value;
        }
      });

      /** Legacy state from the removed Advanced kill switch: a non-empty
       * allowlist with the master flag off (or unset, for agents predating
       * the flag). The builder has no control left for it and the runtime
       * treats it as "no skills", yet the section would render the selection
       * as active. Normalize to enabled so the form matches what the UI
       * shows and a later save persists the displayed behavior.
       *
       * An explicit `skills_scope` is exempt: `none` deliberately keeps the
       * allowlist so returning to `selected` restores it, and flipping the
       * flag there would persist skills-enabled on an agent shown as Off,
       * which `skillDeps` reads as permission to inject authoring tools. */
      if (
        Array.isArray(formValues.skills) &&
        formValues.skills.length > 0 &&
        formValues.skills_enabled !== true &&
        formValues.skills_scope === undefined
      ) {
        formValues.skills_enabled = true;
      }

      const mergedDirtyTools =
        preserveDirtyValues && dirtyFieldsRef.current.tools != null
          ? mergeDirtyToolsWithServerActions(getValues('tools') ?? [], agentTools)
          : undefined;
      reset(formValues, { keepDirtyValues: preserveDirtyValues });
      if (mergedDirtyTools != null) {
        setValue('tools', mergedDirtyTools, { shouldDirty: true });
      }
    },
    [getValues, reset, setValue],
  );

  const onSelect = useCallback(
    (selectedId: string) => {
      const agentExists = !!(selectedId
        ? (agents ?? []).find((agent) => agent.id === selectedId)
        : undefined);

      createMutation.reset();
      if (!agentExists) {
        loadedAgent.current = undefined;
        setCurrentAgentId(undefined);
        return reset(getDefaultAgentFormValues(defaultStatefulCodeEnvironment));
      }

      setCurrentAgentId(selectedId);
    },
    [agents, createMutation, setCurrentAgentId, reset, defaultStatefulCodeEnvironment],
  );

  // Cached data can be available before the parent form has subscribed to resets.
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    const agent = agentQuery.data;
    if (!mounted || !formReady || !agent || !agentQuery.isSuccess) {
      if (!agent) {
        loadedAgent.current = undefined;
      }
      return;
    }
    resetAgentForm(agent, loadedAgent.current === agent.id);
    loadedAgent.current = agent.id;
  }, [agentQuery.data, agentQuery.isSuccess, formReady, mounted, resetAgentForm]);

  useEffect(() => {
    let timerId: NodeJS.Timeout | null = null;

    if (routed || selectedAgentId === lastSelectedAgent.current) {
      return;
    }

    if (selectedAgentId != null && selectedAgentId !== '' && agents) {
      timerId = setTimeout(() => {
        lastSelectedAgent.current = selectedAgentId;
        onSelect(selectedAgentId);
      }, 5);
    }

    return () => {
      if (timerId) {
        clearTimeout(timerId);
      }
    };
  }, [routed, selectedAgentId, agents, onSelect]);

  const createAgent = localize('com_ui_create_new_agent');

  return (
    <Controller
      name="agent"
      control={control}
      render={({ field }) => (
        <ControlCombobox
          containerClassName="px-0"
          selectedValue={(field?.value?.value ?? '') + ''}
          displayValue={field?.value?.label ?? ''}
          selectPlaceholder={field?.value?.value ?? createAgent}
          iconSide="right"
          selectedRightAdornment={selectedOfficialAgent ? <OfficialAgentIcon static /> : undefined}
          searchPlaceholder={localize('com_agents_search_name')}
          searchActions={<MineFilterToggle iconOnly checked={mine} onCheckedChange={setMine} />}
          popoverMaxHeight={SELECTOR_MAX_HEIGHT}
          unsearchedLimit={selectorLimit}
          SelectIcon={field?.value?.icon}
          setValue={onSelect}
          items={
            agents?.map((agent) => ({
              label: agent.name ?? '',
              value: agent.id ?? '',
              icon: agent.icon,
              rightAdornment: agent.is_official === true ? <OfficialAgentIcon /> : undefined,
            })) ?? [
              {
                label: 'Loading...',
                value: '',
              },
            ]
          }
          className={cn(
            'z-50 flex h-9 w-full flex-none items-center justify-center truncate rounded-md bg-transparent font-bold',
          )}
          ariaLabel={localize('com_ui_agent')}
          isCollapsed={false}
          showCarat={true}
        />
      )}
    />
  );
}

const MemoizedAgentSelect = memo(
  AgentSelect,
  (prevProps, nextProps) =>
    prevProps.selectedAgentId === nextProps.selectedAgentId &&
    prevProps.agentQuery.data === nextProps.agentQuery.data &&
    prevProps.agentQuery.isSuccess === nextProps.agentQuery.isSuccess &&
    prevProps.createMutation.data?.id === nextProps.createMutation.data?.id &&
    prevProps.createMutation.isLoading === nextProps.createMutation.isLoading &&
    prevProps.formReady === nextProps.formReady,
);
MemoizedAgentSelect.displayName = 'AgentSelect';

export default MemoizedAgentSelect;
