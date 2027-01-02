import React, { useMemo, useCallback, useEffect, useRef, useState, useId } from 'react';
import isEqual from 'lodash/isEqual';
import cloneDeep from 'lodash/cloneDeep';
import { useNavigate } from 'react-router-dom';
import { LockKeyhole, Plus } from 'lucide-react';
import { useWatch, useForm, FormProvider } from 'react-hook-form';
import { Button, EmptyState, useToastContext } from '@librechat/client';
import {
  MemoryScope,
  MemoryAccess,
  SystemRoles,
  ResourceType,
  EModelEndpoint,
  getEndpointField,
  LocalStorageKeys,
  PermissionBits,
  PermissionTypes,
  Permissions,
  removeCodeExecutionCaller,
  resolveModelCatalogKey,
  resolveStatefulCodeEnvironment,
} from 'librechat-data-provider';
import type { Agent, AgentUpdateParams } from 'librechat-data-provider';
import type { FieldNamesMarkedBoolean } from 'react-hook-form';
import type { AgentParameterConfig, ResolvedAgentParameterSettings } from './parameters';
import type { InstructionsPromptStatus } from './Instructions';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentForm, StringOption } from '~/common';
import type { SaveState } from './Page/Status';
import {
  cn,
  createProviderOption,
  getAvailableAgentSelection,
  getDefaultAgentFormValues,
  getInitialAgentSelection,
  getApiErrorAgentIds,
  getApiErrorMessage,
  getPictureErrorKey,
} from '~/utils';
import {
  useCreateAgentMutation,
  useUpdateAgentMutation,
  useGetAgentByIdQuery,
  useGetExpandedAgentByIdQuery,
  useUploadAgentAvatarMutation,
} from '~/data-provider';
import {
  isRestrictedInstructionsPrompt,
  getInstructionsPromptErrorCode,
  instructionsPromptErrorKeys,
} from './instructionsPromptUtils';
import { useAgentEditor, AgentEditorContext } from '~/components/Automations/useAgentEditor';
import { useSaveShortcut, useAskBeforeReplacing } from '~/components/Workspace/Page/guard';
import { pruneAgentModelParameters, resolveAgentParameterSettings } from './parameters';
import useLoadFailure, { retryAction, useLoadFailures } from '~/hooks/useLoadFailure';
import { WorkspaceActions, useWorkspace } from '~/components/Workspace/presentation';
import { useSelectAgent, useLocalize, useAuthContext, useHasAccess } from '~/hooks';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { allowsSecrets, isStoredAgent } from '~/components/Secrets/shown';
import { useResourcePermissions } from '~/hooks/useResourcePermissions';
import { useAgentPanelContext } from '~/Providers/AgentPanelContext';
import { resolveCapabilityTools } from './Tools/items/capabilities';
import { useModelCatalog } from '~/data-provider/Endpoints/models';
import { hasUnsavedEdits, withStarterDraft } from './Page/unsaved';
import { agentAfterSave } from '~/data-provider/Agents/mutations';
import ResetApprovals from '~/components/Agents/ResetApprovals';
import AgentEditor from '~/components/Automations/AgentEditor';
import { canWriteAccountStorage } from '~/utils/storageOwner';
import { ErrorCard, PanelTransition } from '~/components/ui';
import BackButton from '~/components/SidePanel/BackButton';
import useResetNewConvo from '~/hooks/useResetNewConvo';
import Failed from '~/components/Workspace/Page/Failed';
import { getBodyParserErrorKey } from '~/utils/errors';
import { LoadError } from './InstructionsPromptFields';
import { sameField } from './Version/isActiveVersion';
import AgentPanelSkeleton from './AgentPanelSkeleton';
import SecretsPage from '~/components/Secrets/Page';
import useQueuedSave from './Page/queue';
import PageLoading from './Page/Loading';
import Leaving from './Page/Leaving';
import Back from './Page/Back';
import '~/components/Workspace/Page/page.css';
import './Page/page.css';
import {
  CLEARED_FIELDS,
  isRemoteChoice,
  getRemoteChoice,
  showsLocalTools,
  composeRuntimePayload,
} from './remote';
import { getSupportContactErrors } from './Advanced/SupportContact';
import AdvancedPanel from './Advanced/AdvancedPanel';
import { Panel, isEphemeralAgent } from '~/common';
import { useScrollbar } from './Page/columns';
import AgentConfig from './AgentConfig';
import AgentSelect from './AgentSelect';
import AgentFooter from './AgentFooter';
import Automations from './Automations';
import ModelPanel from './ModelPanel';
import PageForm from './Page/Form';
import Channels from './Channels';

/* Helpers */
function getSaveErrorToastMessage(
  err: unknown,
  baseKey: 'com_agents_update_error' | 'com_agents_create_error',
  localize: (key: TranslationKeys, vars?: Record<string, unknown>) => string,
): string {
  const instructionsPromptErrorCode = getInstructionsPromptErrorCode(err);
  if (instructionsPromptErrorCode) {
    return localize(instructionsPromptErrorKeys[instructionsPromptErrorCode]);
  }
  const bodyErrorKey = getBodyParserErrorKey(err);
  if (bodyErrorKey) {
    return localize(bodyErrorKey);
  }
  const pictureErrorKey = getPictureErrorKey(err);
  if (pictureErrorKey) {
    return localize(pictureErrorKey);
  }
  const fallback =
    err != null && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
      ? err.message.trim()
      : '';
  const detail = getApiErrorMessage(err, fallback);
  const agentIds = getApiErrorAgentIds(err);
  return `${localize(baseKey)}${
    detail ? ` ${localize('com_ui_error')}: ${detail}` : ''
  }${agentIds ? ` (${agentIds.join(', ')})` : ''}`;
}

function getUpdateToastMessage(
  noVersionChange: boolean,
  name: string | null | undefined,
  localize: (key: TranslationKeys, vars?: Record<string, unknown>) => string,
): string {
  if (noVersionChange) {
    return localize('com_ui_no_changes');
  }
  return localize('com_agents_update_success_name', { name: name ?? localize('com_ui_agent') });
}

/**
 * Starters to send with a save, or `undefined` to leave the stored list alone.
 * An untouched list is omitted rather than rewritten: the API accepts more than
 * the builder renders and keeps surrounding whitespace, so an unrelated save
 * must not trim or truncate what another client stored. An edited list is sent
 * trimmed and without blanks; the builder already stops additions at the cap.
 */
export function resolveConversationStarters(
  starters: string[] | undefined,
  stored: string[] | undefined,
): string[] | undefined {
  if (!Array.isArray(starters) || isEqual(starters, stored ?? [])) {
    return undefined;
  }
  return starters.map((starter) => starter.trim()).filter((starter) => starter !== '');
}

/** The starters a save was submitted with, and the agent they belong to (empty for a create). */
export type SubmittedStarters = { agentId: string; starters: string[] | undefined };

/**
 * Whether a finished save may replace the starter rows with the stored list.
 * Only when the form still shows the agent the save was for and the rows still
 * hold what was submitted; edits made while the request was in flight, or rows
 * of another agent selected meanwhile, stay as they are.
 */
export function shouldSyncSavedStarters(
  submitted: SubmittedStarters | null,
  current: SubmittedStarters,
  savedId: string,
): boolean {
  if (!submitted) {
    return false;
  }
  const sameAgent =
    current.agentId === submitted.agentId || (!submitted.agentId && current.agentId === savedId);
  return sameAgent && isEqual(current.starters ?? [], submitted.starters ?? []);
}

/**
 * Whether a finished save may be merged into the selected agent option. The
 * option is the baseline for untouched fields such as starters, so a save that
 * finishes after another agent was selected must not overwrite it.
 */
export function isSavedAgentOption(
  option: AgentForm['agent'],
  savedId: string,
): option is NonNullable<AgentForm['agent']> {
  return option != null && typeof option !== 'string' && option.id === savedId;
}

function savedOption(option: NonNullable<AgentForm['agent']>, saved: Agent) {
  // The response omits cleared fields. Only keep presentation data from the old option.
  const { value, icon, knowledge_files, context_files, code_files, isEditable } = option;
  return {
    value,
    icon,
    knowledge_files,
    context_files,
    code_files,
    isEditable,
    ...agentAfterSave(saved, option),
    label: saved.name ?? '',
  };
}

/**
 * Normalizes the payload sent to the agent update/create endpoints.
 * Handles avatar reset requests for persistent agents independently of avatar uploads.
 * @param {AgentForm} data - Form data from the agent configuration form.
 * @param {string | null} [agent_id] - Agent identifier, if the agent already exists.
 * @param {AgentParameterConfig} [parameterConfig] - Model parameter schema context.
 * @param {{ instructionsPromptChanged: boolean }} flags - Whether the linked-prompt
 *   selection changed, so an update sends the field only on an actual edit. Required,
 *   with no default, so a caller can never silently overwrite a stored link. A create
 *   (no `agent_id`) always sends the resolved link regardless of this flag: there is no
 *   stored value to diff against, and the new agent must not end up unlinked just
 *   because the selection happens to match whatever agent was last open in the panel.
 * @returns {{ payload: Partial<AgentForm>; provider: string; model: string }} Payload metadata.
 */
export function composeAgentUpdatePayload(
  data: AgentForm,
  agent_id: string | null | undefined,
  parameterConfig: AgentParameterConfig | undefined,
  flags: { instructionsPromptChanged: boolean },
) {
  const {
    name,
    artifacts,
    description,
    instructions,
    instructionsSource,
    instructionsPrompt,
    model: _model,
    model_parameters: currentModelParameters,
    provider: _provider,
    agent_ids,
    edges,
    subagents,
    end_after_tools,
    hide_sequential_outputs,
    stateful_code_sessions,
    stateful_code_environment,
    code_environment_id,
    code_environment_ids,
    repositoryInstructions,
    code_workspace_id,
    code_additional_workspace_ids,
    git_identity,
    recursion_limit,
    category,
    support_contact,
    conversation_starters,
    tool_options,
    skills,
    skills_enabled,
    skill_authoring_enabled,
    skills_scope,
    memory_scope,
    memory_access,
    text_only,
    allow_parameter_overrides,
    allow_caller_instructions,
    visuals,
    custom_visuals,
    avatar_action: avatarActionState,
  } = data;

  /** Never re-sends the restricted stub; a real link only exists in `'prompt'` mode. */
  const resolvedInstructionsPrompt =
    instructionsSource === 'prompt' && !isRestrictedInstructionsPrompt(instructionsPrompt)
      ? (instructionsPrompt ?? null)
      : null;
  /** A create has no stored link to diff against, so it always carries the resolved
   *  value; an update sends it only when `flags.instructionsPromptChanged` says the
   *  selection actually moved. */
  const sendInstructionsPrompt = !agent_id || flags.instructionsPromptChanged;

  /* stateful_code_sessions requires Code Interpreter; force it off on save when
   * execute_code is disabled so a stale opt-in can't silently reactivate later. */
  const normalizedStatefulCodeSessions =
    data.execute_code === true ? stateful_code_sessions : false;
  const normalizedToolOptions =
    data.execute_code === true ? tool_options : removeCodeExecutionCaller(tool_options);
  const normalizedStatefulCodeEnvironment = stateful_code_environment ?? 'user';

  const shouldResetAvatar =
    avatarActionState === 'reset' && Boolean(agent_id) && !isEphemeralAgent(agent_id);
  const model = _model ?? '';
  const provider =
    (typeof _provider === 'string' ? _provider : (_provider as StringOption | undefined)?.value) ??
    '';
  /** Pruning reads the complete schema, not the rendered subset, so a role-gated
   *  parameter is preserved rather than deleted when someone without the
   *  permission saves an unrelated edit. `webSearchAllowed` narrows only
   *  `visibleParameters`, which this path does not use. */
  const modelParameterSettings = parameterConfig
    ? resolveAgentParameterSettings({
        ...parameterConfig,
        model,
        provider,
        webSearchAllowed: true,
      })
    : undefined;
  const model_parameters = modelParameterSettings
    ? pruneAgentModelParameters(currentModelParameters, modelParameterSettings)
    : currentModelParameters;
  let normalizedGitIdentity: AgentUpdateParams['git_identity'];
  const gitIdentityName = git_identity?.name?.trim() ?? '';
  const gitIdentityEmail = git_identity?.email?.trim() ?? '';
  if (gitIdentityName || gitIdentityEmail) {
    normalizedGitIdentity = {
      name: gitIdentityName,
      email: gitIdentityEmail,
    };
  } else if (agent_id && git_identity != null) {
    normalizedGitIdentity = null;
  }

  return {
    parameterDraft: modelParameterSettings && {
      settings: modelParameterSettings,
      values: currentModelParameters,
    },
    payload: {
      name,
      artifacts,
      description,
      instructions,
      ...(sendInstructionsPrompt ? { instructionsPrompt: resolvedInstructionsPrompt } : {}),
      model,
      provider,
      model_parameters,
      agent_ids,
      edges,
      subagents,
      end_after_tools,
      hide_sequential_outputs,
      stateful_code_sessions: normalizedStatefulCodeSessions,
      stateful_code_environment: normalizedStatefulCodeEnvironment,
      code_environment_id: agent_id ? code_environment_id : (code_environment_id ?? undefined),
      code_environment_ids:
        agent_id &&
        typeof data.agent === 'object' &&
        isEqual(code_environment_ids ?? [], data.agent?.code_environment_ids ?? [])
          ? undefined
          : code_environment_ids,
      repositoryInstructions,
      code_workspace_id,
      code_additional_workspace_ids,
      git_identity: normalizedGitIdentity,
      recursion_limit:
        typeof recursion_limit === 'number' || recursion_limit === undefined
          ? recursion_limit
          : null,
      category,
      support_contact,
      conversation_starters: resolveConversationStarters(
        conversation_starters,
        data.agent?.conversation_starters,
      ),
      tool_options: normalizedToolOptions,
      skills,
      skills_enabled,
      skill_authoring_enabled,
      skills_scope,
      text_only,
      allow_parameter_overrides,
      allow_caller_instructions,
      visuals,
      custom_visuals,
      memory_access,
      /** The builder hides the scope of an agent that never uses memories, so none is kept. */
      memory_scope: memory_access === MemoryAccess.none ? MemoryScope.user : memory_scope,
      ...(shouldResetAvatar ? { avatar: null } : {}),
    },
    provider,
    model,
  } as const;
}

/**
 * Resolves the linked-prompt value a submission would actually send: `null` in
 * inline mode or for a restricted stub, otherwise the link. Mirrors
 * `resolvedInstructionsPrompt` in `composeAgentUpdatePayload`, so callers on both
 * sides of an equality check agree on what "no editable link" means.
 */
const resolveInstructionsPromptLink = (
  source: AgentForm['instructionsSource'],
  prompt: AgentForm['instructionsPrompt'],
): AgentForm['instructionsPrompt'] =>
  source === 'prompt' && !isRestrictedInstructionsPrompt(prompt) ? (prompt ?? null) : null;

/**
 * Whether the form's linked-prompt selection differs from the agent last loaded from
 * the server, so a save sends `instructionsPrompt` only on an actual edit. Compares
 * resolved links rather than `dirtyFields.instructionsPrompt`: a post-save
 * `reset(..., { keepDirtyValues: true })` can leave that field dirty even though its
 * value already matches what was just persisted, which would resend the link on the
 * next unrelated save and risk overwriting a concurrent change to it.
 */
export function computeInstructionsPromptChanged(
  formSource: AgentForm['instructionsSource'],
  formPrompt: AgentForm['instructionsPrompt'],
  lastLoadedPrompt: AgentForm['instructionsPrompt'] | null | undefined,
): boolean {
  /** `resolveInstructionsPromptLink` collapses both a restricted stub and inline mode
   *  to `null`, so diffing resolved values can't tell "still the stub" apart from
   *  "switched to Inline" when the loaded link was a stub — both resolve to `null` on
   *  the current side. Settle that case directly: it's changed when the form switched
   *  to Inline (the removal must still reach the save) or now holds a real link. */
  if (isRestrictedInstructionsPrompt(lastLoadedPrompt)) {
    return (
      formSource === 'inline' || (formPrompt != null && !isRestrictedInstructionsPrompt(formPrompt))
    );
  }
  const current = resolveInstructionsPromptLink(formSource, formPrompt);
  const stored = resolveInstructionsPromptLink(
    lastLoadedPrompt != null ? 'prompt' : 'inline',
    lastLoadedPrompt ?? null,
  );
  return !isEqual(current, stored);
}

/** PATCH only edits. A form reset fills defaults that older records never stored.
 * Sending a whole form also undoes unrelated edits made in another tab. */
export function agentChanges(
  payload: AgentUpdateParams,
  stored?: Agent,
  draft?: { settings: ResolvedAgentParameterSettings; values: AgentForm['model_parameters'] },
): AgentUpdateParams {
  if (!stored) return payload;
  const changes = { ...payload };
  for (const key of Object.keys(payload) as Array<keyof AgentUpdateParams & keyof Agent>) {
    if (payload[key] === undefined || sameField(key, payload, stored)) {
      delete changes[key];
    }
  }
  // Pin the choice shown for legacy picks on the first save, even when it was left alone.
  const legacyPicks = stored.skills_scope === undefined && stored.skills?.length;
  const skills = ['skills', 'skills_scope', 'skills_enabled'];
  if (legacyPicks || skills.some((key) => key in changes)) {
    changes.skills_scope = payload.skills_scope;
    changes.skills_enabled = payload.skills_enabled;
  }
  // Compare accepted keys and aliases before applying limits. A user can edit
  // an out-of-range value to the exact limit already displayed by the slider.
  if (
    draft &&
    'model_parameters' in changes &&
    isEqual(
      pruneAgentModelParameters(draft.values, draft.settings, 'compare'),
      pruneAgentModelParameters(stored.model_parameters, draft.settings, 'compare'),
    )
  ) {
    delete changes.model_parameters;
  }
  // A second tab may have changed the other parts of this selection.
  if ('provider' in changes || 'model' in changes || 'model_parameters' in changes) {
    changes.provider = payload.provider;
    changes.model = payload.model;
    changes.model_parameters = payload.model_parameters;
  }
  return changes;
}

type UploadAvatarFn = (variables: { agent_id: string; formData: FormData }) => Promise<Agent>;

export interface PersistAvatarChangesParams {
  agentId?: string | null;
  avatarActionState: AgentForm['avatar_action'];
  avatarFile?: File | null;
  uploadAvatar: UploadAvatarFn;
}

/**
 * Uploads a new avatar when the form indicates an avatar upload is pending.
 * The helper ensures we only attempt uploads for persisted agents and when
 * the avatar action is explicitly set to "upload".
 * @returns {Promise<boolean>} Resolves true if an upload occurred, false otherwise.
 */
export async function persistAvatarChanges({
  agentId,
  avatarActionState,
  avatarFile,
  uploadAvatar,
}: PersistAvatarChangesParams): Promise<boolean> {
  if (!agentId || isEphemeralAgent(agentId)) {
    return false;
  }

  if (avatarActionState !== 'upload' || !avatarFile) {
    return false;
  }

  const formData = new FormData();
  formData.append('file', avatarFile, encodeURIComponent(avatarFile.name));

  await uploadAvatar({
    agent_id: agentId,
    formData,
  });

  return true;
}

const AVATAR_ONLY_DIRTY_FIELDS = new Set(['avatar_action', 'avatar_file', 'avatar_preview']);
const IGNORED_DIRTY_FIELDS = new Set(['agent', 'conversation_starter_draft']);

const isNestedDirtyField = (
  value: FieldNamesMarkedBoolean<AgentForm>[keyof AgentForm],
): value is FieldNamesMarkedBoolean<AgentForm> => typeof value === 'object' && value !== null;

const evaluateDirtyFields = (
  fields: FieldNamesMarkedBoolean<AgentForm>,
): { sawDirty: boolean; onlyAvatarDirty: boolean } => {
  let sawDirty = false;

  for (const [key, value] of Object.entries(fields)) {
    if (!value) {
      continue;
    }

    if (IGNORED_DIRTY_FIELDS.has(key)) {
      continue;
    }

    if (isNestedDirtyField(value)) {
      const nested = evaluateDirtyFields(value);
      if (!nested.onlyAvatarDirty) {
        return { sawDirty: true, onlyAvatarDirty: false };
      }
      sawDirty = sawDirty || nested.sawDirty;
      continue;
    }

    sawDirty = true;

    if (AVATAR_ONLY_DIRTY_FIELDS.has(key)) {
      continue;
    }

    return { sawDirty: true, onlyAvatarDirty: false };
  }

  return { sawDirty, onlyAvatarDirty: true };
};

/**
 * Determines whether the dirty form state only contains avatar uploads/resets.
 * This enables short-circuiting the general agent update flow when only the avatar
 * needs to be uploaded.
 */
export const isAvatarUploadOnlyDirty = (
  dirtyFields?: FieldNamesMarkedBoolean<AgentForm>,
): boolean => {
  if (!dirtyFields) {
    return false;
  }

  const result = evaluateDirtyFields(dirtyFields);
  return result.sawDirty && result.onlyAvatarDirty;
};

/**
 * Whether the submission carries an edit the agent update endpoint persists. Only an
 * avatar upload travels through its own endpoint; a reset rides the update payload as
 * `avatar: null` (see `composeAgentUpdatePayload`), so it is an edit like any other.
 */
export const hasPersistedDirtyFields = (
  dirtyFields?: FieldNamesMarkedBoolean<AgentForm>,
  avatarAction?: AgentForm['avatar_action'],
): boolean => {
  if (avatarAction === 'reset') {
    return true;
  }

  if (!dirtyFields) {
    return false;
  }

  const result = evaluateDirtyFields(dirtyFields);
  return result.sawDirty && !result.onlyAvatarDirty;
};

/**
 * Whether the save may have left the stored agent different from the one it replaced,
 * across the fields the submission carried. A dirty field is no promise that anything was
 * written: the server can normalize a submission straight back to the stored value, by
 * pruning a skill that no longer exists or by dropping an MCP tool authorization rejects.
 *
 * `previous` must be the expanded agent. A basic projection omits fields the submission
 * still carries, and the update endpoint answers with their unchanged values, which would
 * read as a change that never happened. Without it the comparison cannot be trusted and
 * reports true, leaving the dirty check to decide: claiming nothing changed for a save
 * that did is the worse error of the two.
 */
export const mayHavePersistedChange = (
  submitted?: AgentUpdateParams,
  previous?: Agent,
  updated?: Agent,
): boolean => {
  if (!submitted || !previous || !updated) {
    return true;
  }

  const fields = Object.keys(submitted) as Array<keyof AgentUpdateParams & keyof Agent>;
  return fields.some((field) => !isEqual(previous[field], updated[field]));
};

/** What a submit did: started a save that reports back, finished one, or saved nothing. */
type SubmitOutcome = 'pending' | 'saved' | 'stopped';

/**
 * `canEditAgent` reads false until the permissions request answers, so a denial drawn before
 * then is a guess: the skeleton stays in its place. An admin can edit at once and never waits.
 */
function getAgentPanelVisibility({
  canEditAgent,
  isInitialLoading,
  selectionLoading,
  permissionsLoading,
}: {
  canEditAgent: boolean;
  isInitialLoading: boolean;
  selectionLoading: boolean;
  permissionsLoading: boolean;
}) {
  return {
    showSkeleton: isInitialLoading || selectionLoading || (!canEditAgent && permissionsLoading),
    showNotAvailable: !canEditAgent && !isInitialLoading && !permissionsLoading,
  };
}

function WorkspaceAgentPanel() {
  const resetNewConvo = useResetNewConvo();
  const navigate = useNavigate();
  const openPageChat = useCallback(
    (id: string) => {
      /* A page has no chat beside it to hand the agent to. The chat it opens begins from its
         address, and one that names no agent begins with what was used last. */
      resetNewConvo();
      const params = new URLSearchParams({ endpoint: EModelEndpoint.agents, agent_id: id });
      navigate({ pathname: '/c/new', search: `?${params.toString()}` });
    },
    [navigate, resetNewConvo],
  );
  return <AgentPanelBody workspace={true} openPageChat={openPageChat} />;
}

export default function AgentPanel() {
  const workspace = useWorkspace();
  return workspace ? <WorkspaceAgentPanel /> : <AgentPanelBody workspace={false} />;
}

function AgentPanelBody({
  workspace,
  openPageChat,
}: {
  workspace: boolean;
  openPageChat?: (id: string) => void;
}) {
  const formId = useId();
  const localize = useLocalize();
  const { user } = useAuthContext();
  const canUseAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const canUseRemoteAgents = useHasAccess({
    permissionType: PermissionTypes.REMOTE_AGENTS,
    permission: Permissions.USE,
  });
  const canUseEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const canCreateEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const { showToast } = useToastContext();
  const {
    activePanel: chosenPanel,
    revealChat,
    agentsConfig,
    startupConfig,
    setActivePanel,
    endpointsConfig,
    setCurrentAgentId,
    agent_id: current_agent_id,
  } = useAgentPanelContext();
  const defaultStatefulCodeEnvironment =
    resolveStatefulCodeEnvironment(
      user?.personalization?.statefulCodeEnvironment ?? 'user',
      agentsConfig?.statefulCodeSessions?.allowedEnvironments,
    ) ?? 'user';

  const { onSelect: onSelectAgent } = useSelectAgent();

  const allowedProviders = useMemo(
    () => new Set(agentsConfig?.allowedProviders),
    [agentsConfig?.allowedProviders],
  );
  const providerEndpoints = useMemo(
    () =>
      Object.keys(endpointsConfig ?? {}).filter(
        (key) =>
          (allowedProviders.size === 0 || allowedProviders.has(key)) &&
          key !== EModelEndpoint.agents,
      ),
    [endpointsConfig, allowedProviders],
  );
  const providers = useMemo(
    () => providerEndpoints.map((provider) => createProviderOption(provider)),
    [providerEndpoints],
  );
  const modelsQuery = useModelCatalog(
    { refetchOnMount: 'always' },
    { eager: true, endpoints: providerEndpoints },
  );
  const isProviderReady = useCallback(
    (provider: string) => {
      const key = resolveModelCatalogKey(provider, modelsQuery.endpointQueries);
      const query = modelsQuery.endpointQueries[key];
      return (
        providerEndpoints.includes(key) &&
        query?.isFetchedAfterMount === true &&
        query.isSuccess &&
        !query.isFetching
      );
    },
    [modelsQuery.endpointQueries, providerEndpoints],
  );
  const basicAgentQuery = useGetAgentByIdQuery(current_agent_id);

  const { hasPermission, isLoading: permissionsLoading } = useResourcePermissions(
    ResourceType.AGENT,
    basicAgentQuery.data?._id || '',
  );

  const canEdit = hasPermission(PermissionBits.EDIT);
  /** Same editor-visibility bypass `canEditAgent` grants admins below: an admin can open
   *  the editor for a linked agent even without ACL EDIT on it. */
  const hasEditorAccess = canEdit || user?.role === SystemRoles.ADMIN;

  const isPersistedAgent = Boolean(current_agent_id) && !isEphemeralAgent(current_agent_id);
  const expandedAgentQuery = useGetExpandedAgentByIdQuery(current_agent_id ?? '', {
    enabled: isPersistedAgent && hasEditorAccess && !permissionsLoading,
  });

  const agentQuery =
    hasEditorAccess && expandedAgentQuery.data ? expandedAgentQuery : basicAgentQuery;

  /** `instructionsPrompt` only ever arrives on the expanded query. A persisted,
   *  editable agent stays in a disabled loading (or error) state here until that
   *  query resolves, instead of briefly reading a linked agent as unlinked. */
  let instructionsPromptStatus: InstructionsPromptStatus = 'ready';
  if (isPersistedAgent && hasEditorAccess && !expandedAgentQuery.data) {
    instructionsPromptStatus = expandedAgentQuery.isError ? 'error' : 'loading';
  }
  const retryInstructionsPrompt = useCallback(() => {
    if (!expandedAgentQuery.isFetching) {
      void expandedAgentQuery.refetch({ cancelRefetch: false });
    }
  }, [expandedAgentQuery]);

  const models = useMemo(() => {
    const available: Record<string, string[] | undefined> = {};
    for (const endpoint of providerEndpoints) {
      if (isProviderReady(endpoint)) {
        available[endpoint] = modelsQuery.data[endpoint];
      }
    }
    return available;
  }, [isProviderReady, modelsQuery.data, providerEndpoints]);
  const methods = useForm<AgentForm>({
    defaultValues: getDefaultAgentFormValues(defaultStatefulCodeEnvironment),
    mode: 'onChange',
  });

  const {
    control,
    handleSubmit,
    reset,
    getValues,
    setValue,
    setError,
    resetField,
    formState: { dirtyFields, errors, isSubmitted },
  } = methods;
  const providerOption = useWatch({ control, name: 'provider' });
  const selectedProvider = String(
    typeof providerOption === 'string' ? providerOption : (providerOption?.value ?? ''),
  );
  const selectedProviderKey = resolveModelCatalogKey(selectedProvider, modelsQuery.endpointQueries);
  const modelsReady = !selectedProvider || isProviderReady(selectedProvider);
  const endpointFailureQueries = useMemo(
    () =>
      Object.fromEntries(
        providerEndpoints.map((endpoint) => {
          const q = modelsQuery.endpointQueries[endpoint];
          return [
            endpoint,
            q && {
              ...q,
              data: q.isSuccess ? true : undefined,
              isError: q.isFetchedAfterMount === true && q.isError === true,
            },
          ];
        }),
      ),
    [providerEndpoints, modelsQuery.endpointQueries],
  );
  const selectedModelFailure = useLoadFailure(
    endpointFailureQueries[selectedProviderKey] ?? {},
    `${current_agent_id ?? ''}|${selectedProviderKey}`,
  );
  const modelFailure = useLoadFailures(
    endpointFailureQueries,
    providerEndpoints,
    current_agent_id ?? '',
  );
  const modelsError = selectedModelFailure != null;
  /** The form as the last save sent it, copied because field edits change objects in place. */
  const sentRef = useRef<AgentForm>();
  const markSent = useCallback(() => {
    /* The stored agent beside the fields holds rendered icons, which are not for copying. */
    const { agent: _agent, ...fields } = getValues();
    sentRef.current = cloneDeep(fields);
  }, [getValues]);
  const submittedStartersRef = useRef<SubmittedStarters | null>(null);
  const submittedInstructionsRef = useRef<{
    agentId: string;
    source: AgentForm['instructionsSource'];
    link: AgentForm['instructionsPrompt'];
  } | null>(null);
  const syncSavedInstructions = useCallback(
    (saved: Agent) => {
      const submitted = submittedInstructionsRef.current;
      submittedInstructionsRef.current = null;
      if (!submitted) {
        return;
      }
      const currentId = getValues('id') ?? '';
      const sameAgent =
        currentId === submitted.agentId || (!submitted.agentId && currentId === saved.id);
      if (
        !sameAgent ||
        getValues('instructionsSource') !== submitted.source ||
        !isEqual(getValues('instructionsPrompt') ?? null, submitted.link ?? null)
      ) {
        return;
      }
      const link = saved.instructionsPrompt ?? null;
      resetField('instructionsPrompt', { defaultValue: link });
      resetField('instructionsSource', { defaultValue: link == null ? 'inline' : 'prompt' });
    },
    [getValues, resetField],
  );
  /** The save may trim or drop starters; show what was stored, not what was typed. */
  const syncSavedStarters = useCallback(
    (saved: Agent) => {
      const submitted = submittedStartersRef.current;
      submittedStartersRef.current = null;
      const current = {
        agentId: getValues('id') ?? '',
        starters: getValues('conversation_starters'),
      };
      if (!shouldSyncSavedStarters(submitted, current, saved.id)) {
        return;
      }
      resetField('conversation_starters', { defaultValue: saved.conversation_starters ?? [] });
    },
    [getValues, resetField],
  );
  /** A switch to a remote agent stored it without these fields, so the form drops them too. */
  const syncRemote = useCallback(
    (saved: Agent, switched: AgentUpdateParams['sdk_runtime']) => {
      const { picked } = getRemoteChoice(endpointsConfig, switched);
      if (!picked || getValues('id') !== saved.id || getValues('sdk_runtime')?.id !== picked.id) {
        return;
      }
      const defaults = getDefaultAgentFormValues();
      for (const name of CLEARED_FIELDS) {
        const defaultValue = Reflect.get(defaults, name);
        /** `resetField` leaves alone a field that no input registered, such as the tools. */
        setValue(name, defaultValue, { shouldDirty: true });
        resetField(name, { defaultValue });
      }
    },
    [endpointsConfig, getValues, resetField, setValue],
  );
  const [restoring, setRestoring] = useState(false);
  const [isAvatarUploadInFlight, setIsAvatarUploadInFlight] = useState(false);

  const uploadAvatarMutation = useUploadAgentAvatarMutation({
    onMutate: (variables) => afterSave.begin(variables),
    onSuccess: (updatedAgent, variables) => {
      if (!afterSave.current(variables)) return;
      showToast({ message: localize('com_ui_upload_agent_avatar') });
      /* The stored avatar, written back: not an edit made while a queued save waits. */
      afterSave.quietly();

      setValue('avatar_preview', updatedAgent.avatar?.filepath ?? '', { shouldDirty: false });
      setValue('avatar_file', null, { shouldDirty: false });
      setValue('avatar_action', null, { shouldDirty: false });

      const agentOption = getValues('agent');
      if (isSavedAgentOption(agentOption, updatedAgent.id)) {
        setValue('agent', savedOption(agentOption, updatedAgent), { shouldDirty: false });
      }
    },
    onError: (error) => {
      showToast({
        message: localize(getPictureErrorKey(error) ?? 'com_ui_upload_error'),
        status: 'error',
      });
    },
  });

  const syncAvatar = (file: File | undefined, saved: Agent) => {
    if (!file || file !== getValues('avatar_file')) return;
    setValue('avatar_preview', saved.avatar?.filepath ?? '', { shouldDirty: false });
    setValue('avatar_file', null, { shouldDirty: false });
    setValue('avatar_action', null, { shouldDirty: false });
  };

  const handleAvatarUpload = useCallback(
    async (agentId?: string | null) => {
      const avatarActionState = getValues('avatar_action');
      const avatarFile = getValues('avatar_file');
      if (!agentId || isEphemeralAgent(agentId) || avatarActionState !== 'upload' || !avatarFile) {
        return false;
      }

      setIsAvatarUploadInFlight(true);
      try {
        return await persistAvatarChanges({
          agentId,
          avatarActionState,
          avatarFile,
          uploadAvatar: uploadAvatarMutation.mutateAsync,
        });
      } catch (error) {
        console.error('[AgentPanel] Avatar upload failed', error);
        throw error;
      } finally {
        setIsAvatarUploadInFlight(false);
      }
    },
    [getValues, uploadAvatarMutation],
  );
  const agent_id = useWatch({ control, name: 'id' });
  const selectionReady = !isPersistedAgent || agent_id === current_agent_id;
  // The builder's fields subscribe after reset installs this selection's values.
  const basicFailed = basicAgentQuery.isError && !basicAgentQuery.data;
  const selectionFailed = !selectionReady && (basicFailed || instructionsPromptStatus === 'error');
  const selectionLoading = !selectionReady && !selectionFailed;
  /** What to do once the next save has landed, such as opening a chat with what was
   *  just stored. Cleared when that save fails or never starts, and skipped when a field
   *  was edited while it ran. */
  const afterSave = useQueuedSave(methods.watch, current_agent_id);
  const runAfterSave = afterSave.run;
  const previousVersionRef = useRef<number | undefined>();
  const submittedDirtyRef = useRef(false);
  const submittedRef = useRef<{ payload?: AgentUpdateParams; previous?: Agent }>({});
  /** The linked-prompt selection last seen from the server, compared against the form's
   *  current value to decide whether a save carries an actual edit (see
   *  `computeInstructionsPromptChanged`). `AgentSelect`'s post-save `reset(..., {
   *  keepDirtyValues: true })` can leave `dirtyFields.instructionsPrompt` true even after
   *  the field's value again matches what was just persisted, so `dirtyFields` alone
   *  cannot answer "did this save change the link" without risking a stale resend that
   *  overwrites a concurrent edit. */
  const lastLoadedInstructionsPromptRef = useRef<AgentForm['instructionsPrompt']>(null);
  /** Clears the remembered link the moment the selected agent changes, including a
   *  switch to "create new" (`current_agent_id` becomes `undefined`). Without this, a
   *  stale ref from the previously open agent survives the switch, `agentQuery.data`
   *  never turns truthy again for the id that's gone, and the effect below never gets a
   *  chance to correct it, so a new agent linked to the same group as the old one reads
   *  as "unchanged" and the link is dropped from the create payload. */
  useEffect(() => {
    lastLoadedInstructionsPromptRef.current = null;
  }, [current_agent_id]);
  useEffect(() => {
    /** Only a 'ready' status carries data that can speak to the link: the expanded
     *  query resolved, or editor access doesn't apply and the basic query is all
     *  there is. A pending or failed expanded query must not overwrite the ref with
     *  the basic projection's `undefined`. */
    if (instructionsPromptStatus === 'ready' && agentQuery.data) {
      lastLoadedInstructionsPromptRef.current = agentQuery.data.instructionsPrompt ?? null;
    }
  }, [agentQuery.data, instructionsPromptStatus]);

  useEffect(() => {
    if (endpointsConfig == null) {
      return;
    }

    const storedProvider = localStorage.getItem(LocalStorageKeys.LAST_AGENT_PROVIDER) ?? '';
    const storedModel = localStorage.getItem(LocalStorageKeys.LAST_AGENT_MODEL) ?? '';
    const storedKey = resolveModelCatalogKey(storedProvider, modelsQuery.endpointQueries);
    // Only a successful mounted fetch can invalidate a remembered model.
    if (providerEndpoints.includes(storedKey) && !isProviderReady(storedProvider)) {
      return;
    }
    const storedSelection = getAvailableAgentSelection({
      provider: storedProvider,
      model: storedModel,
      providers,
      models,
    });

    if (canWriteAccountStorage()) {
      if (storedSelection.provider !== storedProvider) {
        localStorage.removeItem(LocalStorageKeys.LAST_AGENT_PROVIDER);
        localStorage.removeItem(LocalStorageKeys.LAST_AGENT_MODEL);
      } else if (storedSelection.model !== storedModel) {
        localStorage.removeItem(LocalStorageKeys.LAST_AGENT_MODEL);
      }
    }

    if (
      current_agent_id ||
      dirtyFields.provider === true ||
      dirtyFields.model === true ||
      (providerEndpoints.includes(
        resolveModelCatalogKey(selectedProvider, modelsQuery.endpointQueries),
      ) &&
        !isProviderReady(selectedProvider))
    ) {
      return;
    }

    const initialSelection = getInitialAgentSelection(storedSelection, providerEndpoints, models);
    const selectedModel = getValues('model') ?? '';

    if (initialSelection.provider !== selectedProvider) {
      setValue('provider', createProviderOption(initialSelection.provider));
    }
    if (initialSelection.model !== selectedModel) {
      setValue('model', initialSelection.model);
    }
  }, [
    current_agent_id,
    dirtyFields.model,
    dirtyFields.provider,
    endpointsConfig,
    getValues,
    models,
    modelsQuery.endpointQueries,
    isProviderReady,
    providerEndpoints,
    providers,
    selectedProvider,
    setValue,
  ]);

  /* Mutations */
  const update = useUpdateAgentMutation({
    onMutate: (variables) => {
      afterSave.begin(variables);
      /** The agent as it stands before the write, taken from the expanded query so every
       *  submitted field is comparable. The mutation replaces this cache entry on success,
       *  so it has to be captured here to stay comparable afterwards. */
      previousVersionRef.current = agentQuery.data?.version;
      submittedDirtyRef.current = hasPersistedDirtyFields(dirtyFields, getValues('avatar_action'));
      submittedRef.current = { payload: variables.data, previous: expandedAgentQuery.data };
    },
    onSuccess: (data, variables) => {
      if (!afterSave.current(variables)) return;
      afterSave.land();
      const avatarActionState = getValues('avatar_action');
      /** An update whose result matches the newest version is written without recording a
       *  version entry, so an unchanged count no longer means the save was a no-op. Only
       *  a save that both carried no edit and left the agent as it found it can claim
       *  nothing changed. */
      const persistedEdit =
        submittedDirtyRef.current &&
        mayHavePersistedChange(submittedRef.current.payload, submittedRef.current.previous, data);
      const noVersionChange =
        !persistedEdit &&
        previousVersionRef.current !== undefined &&
        data.version === previousVersionRef.current;
      showToast({
        message: getUpdateToastMessage(noVersionChange, data.name, localize),
        status: noVersionChange ? 'info' : undefined,
      });

      syncSavedInstructions(data);
      syncSavedStarters(data);
      syncRemote(data, submittedRef.current.payload?.sdk_runtime);

      const agentOption = getValues('agent');
      if (isSavedAgentOption(agentOption, data.id)) {
        setValue('agent', savedOption(agentOption, data), { shouldDirty: false });
      }

      syncAvatar(variables.data.avatar_file, data);
      if (variables.data.avatar === null && avatarActionState === 'reset') {
        afterSave.quietly();
        setValue('avatar_action', null, { shouldDirty: false });
        setValue('avatar_file', null, { shouldDirty: false });
        setValue('avatar_preview', '', { shouldDirty: false });
      }

      // Clear the refs after use
      previousVersionRef.current = undefined;
      submittedDirtyRef.current = false;
      submittedRef.current = {};
      runAfterSave(data.id ?? agent_id);
    },
    onError: (err, variables) => {
      /* Reported even after a switch: the form no longer holds the edits this save carried. */
      if (afterSave.current(variables)) afterSave.drop();
      showToast({
        message: getSaveErrorToastMessage(err, 'com_agents_update_error', localize),
        status: 'error',
      });
    },
  });

  const create = useCreateAgentMutation({
    onMutate: (variables) => afterSave.begin(variables),
    onSuccess: (data, variables) => {
      if (!afterSave.current(variables)) return;
      // Replacing "new" with the created ID would cancel a blocked Back.
      afterSave.land(data.id);
      const leaving = workspace && afterSave.pending();
      const adopt = () => setCurrentAgentId(data.id);
      syncSavedInstructions(data);
      syncSavedStarters(data);
      if (!leaving) adopt();
      showToast({
        message: `${localize('com_agents_create_success')} ${
          data.name ?? localize('com_ui_agent')
        }`,
      });

      syncAvatar(variables.avatar_file, data);
      runAfterSave(data.id, leaving ? adopt : undefined);
    },
    onError: (err, variables) => {
      if (afterSave.current(variables)) afterSave.drop();
      showToast({
        message: getSaveErrorToastMessage(err, 'com_agents_create_error', localize),
        status: 'error',
      });
    },
  });

  const save = useCallback(
    async (form: AgentForm): Promise<SubmitOutcome> => {
      if (!selectionReady || restoring) {
        return 'stopped';
      }
      /* The page's free starter line reads as a starter, so every save takes what stands on it,
         also one that starts while somebody is still typing there. */
      const starters = workspace ? withStarterDraft(form) : null;
      const data = starters ? { ...form, conversation_starters: starters } : form;
      const promoteStarter = () => {
        if (!starters) return;
        afterSave.quietly();
        setValue('conversation_starters', starters, { shouldDirty: true });
        setValue('conversation_starter_draft', '');
      };
      const supportContactErrors = getSupportContactErrors(data.support_contact, localize);
      if (supportContactErrors.name != null || supportContactErrors.email != null) {
        if (supportContactErrors.name != null) {
          setError('support_contact.name', {
            type: 'minLength',
            message: supportContactErrors.name,
          });
        }
        if (supportContactErrors.email != null) {
          setError('support_contact.email', {
            type: 'validate',
            message: supportContactErrors.email,
          });
        }
        if (!workspace) {
          setActivePanel(Panel.advanced);
        }
        return 'stopped';
      }
      const remote = getRemoteChoice(endpointsConfig, data.sdk_runtime);

      /** A persisted agent whose expanded query hasn't resolved (or failed) carries no
       *  trustworthy link to diff against: the form may still hold the previously
       *  selected agent's link (see `AgentSelect`). Force the flag false so the save
       *  cannot patch that stale link onto this agent; other fields still save. */
      const instructionsPromptChanged =
        agent_id && instructionsPromptStatus !== 'ready'
          ? false
          : computeInstructionsPromptChanged(
              data.instructionsSource,
              data.instructionsPrompt,
              lastLoadedInstructionsPromptRef.current,
            );
      const composed = composeAgentUpdatePayload(
        data,
        agent_id,
        { endpointsConfig, startupConfig },
        { instructionsPromptChanged },
      );
      const basePayload = {
        ...composed.payload,
        ...(data.avatar_action === 'upload' &&
          data.avatar_file && { avatar_file: data.avatar_file }),
        ...composeRuntimePayload(data, remote, {
          model: composed.model,
          provider: composed.provider,
          tools: Array.from(new Set([...(data.tools ?? []), ...resolveCapabilityTools(data)])),
        }),
      };
      const { provider, model } = basePayload;

      if (agent_id) {
        const changes = agentChanges(
          basePayload,
          isSavedAgentOption(data.agent, agent_id) ? data.agent : undefined,
          dirtyFields.model_parameters && Object.keys(data.model_parameters ?? {}).length === 0
            ? undefined
            : composed.parameterDraft,
        );
        if (
          data.avatar_action === 'upload' &&
          !starters &&
          isAvatarUploadOnlyDirty(dirtyFields) &&
          Object.keys(changes).every((key) => key === 'avatar_file')
        ) {
          try {
            markSent();
            const uploaded = await handleAvatarUpload(agent_id);
            if (uploaded) {
              return 'saved';
            }
            showToast({
              message: localize('com_agents_avatar_upload_error'),
              status: 'error',
            });
          } catch (error) {
            console.error('[AgentPanel] Avatar upload failed for avatar-only submission', error);
            showToast({
              message: localize(getPictureErrorKey(error) ?? 'com_agents_avatar_upload_error'),
              status: 'error',
            });
          }
          return 'stopped';
        }
        submittedInstructionsRef.current =
          'instructionsPrompt' in basePayload
            ? { agentId: agent_id, source: data.instructionsSource, link: data.instructionsPrompt }
            : null;
        submittedStartersRef.current = { agentId: agent_id, starters: data.conversation_starters };
        promoteStarter();
        markSent();
        await update.mutateAsync({ agent_id, data: changes }).catch(() => undefined);
        return 'pending';
      }

      if (!provider || !model) {
        showToast({
          message: localize('com_agents_missing_provider_model'),
          status: 'error',
        });
        return 'stopped';
      }
      if (!isRemoteChoice(remote) && !isProviderReady(provider)) {
        showToast({
          message: localize('com_error_models_not_loaded'),
          status: 'error',
        });
        return 'stopped';
      }
      if (
        !isRemoteChoice(remote) &&
        !(models[resolveModelCatalogKey(provider, models)] ?? []).includes(model)
      ) {
        showToast({
          message: localize('com_error_model_not_found'),
          status: 'error',
        });
        return 'stopped';
      }
      if (!data.name) {
        showToast({
          message: localize('com_agents_missing_name'),
          status: 'error',
        });
        return 'stopped';
      }

      submittedInstructionsRef.current = {
        agentId: '',
        source: data.instructionsSource,
        link: data.instructionsPrompt,
      };
      submittedStartersRef.current = { agentId: '', starters: data.conversation_starters };
      promoteStarter();
      markSent();
      await create
        .mutateAsync({
          ...basePayload,
          recursion_limit: basePayload.recursion_limit ?? undefined,
          git_identity: basePayload.git_identity ?? undefined,
          repositoryInstructions: basePayload.repositoryInstructions,
        })
        .catch(() => undefined);
      return 'pending';
    },
    [
      agent_id,
      create,
      dirtyFields,
      endpointsConfig,
      handleAvatarUpload,
      instructionsPromptStatus,
      markSent,
      models,
      isProviderReady,
      restoring,
      selectionReady,
      setActivePanel,
      setError,
      setValue,
      afterSave,
      update,
      showToast,
      startupConfig,
      workspace,
      localize,
    ],
  );

  /** Selecting an agent starts a chat with it, so the host first reveals the chat (on the
   *  narrow layout, by closing the drawer this builder sits in). */
  const handleSelectAgent = useCallback(() => {
    if (agent_id) {
      revealChat(() => onSelectAgent(agent_id));
    }
  }, [agent_id, onSelectAgent, revealChat]);

  const canEditAgent = useMemo(() => {
    if (!agentQuery.data?.id) {
      return true;
    }

    return hasEditorAccess;
  }, [agentQuery.data?.id, hasEditorAccess]);

  /** The secrets are a page of their own, for a stored agent and those who edit it. The form
   *  stays as it is behind it, with its edits, so to the form the builder is still open. */
  const mayOpenSecrets = hasEditorAccess && agentsConfig != null && isStoredAgent(current_agent_id);
  const secretsOpen = chosenPanel === Panel.secrets && mayOpenSecrets && selectionReady;
  const activePanel = chosenPanel === Panel.secrets ? Panel.builder : chosenPanel;
  const closeSecrets = () => setActivePanel(Panel.builder);
  const secretsPage = secretsOpen && current_agent_id && (
    <SecretsPage
      key={current_agent_id}
      agentId={current_agent_id}
      isOff={!allowsSecrets(agentsConfig)}
    />
  );

  const showChannels =
    (activePanel === Panel.builder || workspace) &&
    !agentQuery.isInitialLoading &&
    Boolean(user?.id) &&
    agentsConfig?.channels?.enabled === true &&
    canUseAgents &&
    canUseRemoteAgents &&
    (!isPersistedAgent ||
      user?.role === SystemRoles.ADMIN ||
      (!permissionsLoading && hasPermission(PermissionBits.SHARE)));

  const channelsSection =
    showChannels && user?.id ? (
      <Channels
        discord={agentsConfig?.channels?.discord?.enabled === true}
        agentId={isPersistedAgent ? current_agent_id! : undefined}
        userId={user.id}
        tenantId={user.tenantId}
        isAdmin={user.role === SystemRoles.ADMIN}
      />
    ) : null;

  /**
   * Schedules and event subscriptions on this agent, together. Each user of the agent sets up
   * their own, so editing it is not required. Whether the deployment runs schedules is its own
   * switch, since the permission defaults to granted.
   */
  const canSchedules = mayUseSchedules && schedulesEnabled(startupConfig?.interface?.schedules);
  const automationsUnavailable = startupConfig?.automationsUnavailable === 'clustered';
  const showAutomations =
    (activePanel === Panel.builder || workspace) &&
    !agentQuery.isInitialLoading &&
    Boolean(user?.id) &&
    canUseAgents &&
    (canUseEvents || canSchedules);
  const automationAgent = isPersistedAgent ? current_agent_id! : undefined;
  const eventsSection = showAutomations ? (
    <Automations
      agentId={automationAgent}
      canSchedules={canSchedules}
      canEvents={canUseEvents}
      canCreateEvents={canCreateEvents}
      unavailable={automationsUnavailable}
    />
  ) : null;

  const formRef = useRef<HTMLFormElement>(null);
  const agentName = useWatch({ control, name: 'name' });
  const binding = useWatch({ control, name: 'sdk_runtime' });
  const remote = useMemo(
    () => getRemoteChoice(endpointsConfig, binding),
    [endpointsConfig, binding],
  );
  const loading = agentQuery.isInitialLoading;
  const { showSkeleton, showNotAvailable } = getAgentPanelVisibility({
    canEditAgent,
    isInitialLoading: loading,
    selectionLoading,
    permissionsLoading,
  });
  const selectionError = selectionFailed ? (
    <LoadError
      messageKey="com_agents_error_title"
      onRetry={
        basicFailed
          ? () => {
              if (!basicAgentQuery.isFetching) {
                void basicAgentQuery.refetch({ cancelRefetch: false });
              }
            }
          : retryInstructionsPrompt
      }
      retrying={basicFailed ? basicAgentQuery.isFetching : expandedAgentQuery.isFetching}
    />
  ) : null;
  const isSaving =
    restoring ||
    create.isLoading ||
    update.isLoading ||
    isAvatarUploadInFlight ||
    uploadAvatarMutation.isLoading;
  const sent =
    create.isLoading || update.isLoading || isAvatarUploadInFlight ? sentRef.current : undefined;
  const saveFailed = create.isError || update.isError;
  const canChat = isPersistedAgent && !loading;
  /** Only a saved agent has a history. */
  const hasHistory = canEditAgent && isPersistedAgent && !loading;
  const panes = useScrollbar();
  /** Whether edits are pending is left to the parts that show it, which follow the form
   *  as it is typed; this panel would otherwise re-render on every keystroke. */
  let saveState: SaveState = 'saved';
  if (!canEditAgent) {
    saveState = 'view';
  } else if (isSaving) {
    saveState = 'saving';
  } else if (saveFailed) {
    saveState = 'failed';
  } else if (isSubmitted && Object.keys(errors).length > 0) {
    saveState = 'invalid';
  } else if (!agent_id) {
    saveState = 'new';
  }

  const canCreateSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const automation = useAgentEditor(
    workspace && showAutomations && !automationsUnavailable ? automationAgent : undefined,
    {
      canSchedules,
      canEvents: canUseEvents,
      canCreateSchedules,
      canCreateEvents,
    },
  );
  const editingAutomation = automation.selection != null;
  const covered = editingAutomation && (!canEditAgent || !automation.columns.split);
  useSaveShortcut(formRef, workspace && canEditAgent && !covered && !secretsOpen, isSaving);

  const openChat = useCallback(
    (id: string) => revealChat(() => (openPageChat ? openPageChat(id) : onSelectAgent(id))),
    [onSelectAgent, openPageChat, revealChat],
  );
  /** Saves, then runs `action` with the stored agent's id once the save has landed. A chat
   *  only ever runs what is stored, so this is how unsaved edits reach one. */
  const saveThen = useCallback(
    async (action?: (agentId: string) => void, cancel?: () => void) => {
      const attempt = !isSaving && afterSave.acquire();
      if (!attempt) {
        cancel?.();
        return;
      }
      if (action) afterSave.queue(action, cancel);
      try {
        await handleSubmit(async (data) => {
          if (!attempt.active()) return;
          const outcome = await save(data);
          // Picture-only saves finish here. Other writes run the action in onSuccess.
          if (attempt.active() && outcome === 'saved') runAfterSave(agent_id);
        })();
      } finally {
        attempt.release();
      }
    },
    [afterSave, agent_id, handleSubmit, isSaving, save, runAfterSave],
  );
  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void saveThen();
  };
  const askBeforeReplacing = useAskBeforeReplacing(EModelEndpoint.agents);
  const startNewAgent = () =>
    askBeforeReplacing(() => {
      reset(getDefaultAgentFormValues(defaultStatefulCodeEnvironment));
      setCurrentAgentId(undefined);
    });
  const startChat = () =>
    !restoring &&
    automation.ask(() => {
      const { dirtyFields: dirty, defaultValues } = methods.formState;
      const values = getValues();
      const unsaved =
        (workspace && withStarterDraft(values) != null) ||
        hasUnsavedEdits(dirty, values, defaultValues);
      if (canEditAgent && unsaved) {
        saveThen(openChat);
        return;
      }
      if (agent_id) {
        openChat(agent_id);
      }
    });

  // A restore replaces the entire draft, unlike a background refetch of this same agent.
  const [revision, setRevision] = useState(0);
  const agentSelect = (
    <AgentSelect
      key={revision}
      createMutation={create}
      agentQuery={agentQuery}
      setCurrentAgentId={setCurrentAgentId}
      selectedAgentId={agentQuery.isInitialLoading ? null : (current_agent_id ?? null)}
      defaultStatefulCodeEnvironment={defaultStatefulCodeEnvironment}
      formReady={!permissionsLoading && instructionsPromptStatus === 'ready'}
      routed={workspace}
    />
  );
  const modelPanel = (
    <ModelPanel
      providers={providers}
      modelsError={modelsError}
      modelsReady={modelsReady}
      modelFailure={modelFailure}
      setActivePanel={setActivePanel}
    />
  );
  const footer = !covered &&
    canEditAgent &&
    selectionReady &&
    !agentQuery.isInitialLoading &&
    !secretsOpen && (
      <AgentFooter
        formId={formId}
        save={saveState}
        version={agentQuery.data?.version}
        onStartChat={workspace && canChat ? startChat : undefined}
        createMutation={create}
        updateMutation={update}
        isAvatarUploading={isAvatarUploadInFlight || uploadAvatarMutation.isLoading}
        remote={isRemoteChoice(remote)}
        activePanel={activePanel}
        setActivePanel={setActivePanel}
        setCurrentAgentId={setCurrentAgentId}
      />
    );

  if (workspace) {
    const editable = canEditAgent && selectionReady && !loading;
    /* Keep the agent form mounted while the automation takes over its main column. */
    return (
      <FormProvider {...methods}>
        <Back
          name={agentName ?? ''}
          isSaving={isSaving}
          sent={sent}
          onSaveAndLeave={saveThen}
          onBack={secretsOpen ? closeSecrets : undefined}
        />
        <div data-workspace-wide="" data-page="" data-agent-page="">
          {editable && !covered && saveFailed && (
            <Failed
              formId={formId}
              onDismiss={() => {
                create.reset();
                update.reset();
              }}
            />
          )}
          {secretsPage && (
            <div className="min-h-0 flex-1 overflow-y-auto px-(--page-gutter) py-4">
              {secretsPage}
            </div>
          )}
          <div
            ref={panes}
            data-page-panes=""
            data-automation-open={editingAutomation || undefined}
            data-automation-covered={covered || undefined}
            data-automation-return={automation.returning || undefined}
            className={secretsOpen ? 'hidden!' : undefined}
          >
            <AgentEditorContext.Provider value={automation}>
              <form
                ref={formRef}
                id={formId}
                /* Fields validate through the form and say so beside their label; the
                 browser's own bubble would cover that message. */
                noValidate={true}
                onSubmit={onSubmit}
                aria-label="Agent configuration form"
                data-page-form=""
                inert={covered ? '' : undefined}
              >
                {/* A page reaches other agents through its list, so the switcher stays only for
                the form state it loads. */}
                <div className="hidden">{agentSelect}</div>
                {showSkeleton && (
                  <PageLoading
                    channels={agentsConfig?.channels?.enabled === true && canUseRemoteAgents}
                    remote={remote.options.length > 0}
                    address={
                      getEndpointField(endpointsConfig, EModelEndpoint.agents, 'a2aServing') ===
                      true
                    }
                  />
                )}
                {selectionError}
                {showNotAvailable && (
                  <div data-agent-locked="">
                    <div className="flex flex-col items-center gap-4 py-8">
                      <EmptyState
                        icon={LockKeyhole}
                        title={localize('com_agents_editor_view_only')}
                        description={localize('com_agents_editor_view_only_desc')}
                      />
                      {agentQuery.data?.id && <ResetApprovals agentId={agentQuery.data.id} />}
                      {channelsSection != null && (
                        <div className="w-full max-w-md">{channelsSection}</div>
                      )}
                      {eventsSection != null && (
                        <div className="w-full max-w-md">{eventsSection}</div>
                      )}
                    </div>
                  </div>
                )}
                {editable && (
                  <PageForm
                    modelPanel={modelPanel}
                    modelError={
                      modelFailure != null && (
                        <ErrorCard
                          message={localize('com_error_models_not_loaded')}
                          manualRetryFailed={modelFailure.manualRetryFailed}
                          action={retryAction(modelFailure, localize('com_ui_retry'))}
                        />
                      )
                    }
                    instructionsPromptStatus={instructionsPromptStatus}
                    onRetryInstructionsPrompt={retryInstructionsPrompt}
                    channels={channelsSection}
                    automations={eventsSection}
                    editingAutomation={editingAutomation}
                    providers={providers}
                    remote={remote}
                    history={hasHistory}
                    isSaving={isSaving}
                    onRestoring={setRestoring}
                    onRestored={() => {
                      if (editingAutomation) automation.close();
                      setRevision((value) => value + 1);
                    }}
                  />
                )}
                {showNotAvailable && (
                  <WorkspaceActions>
                    <span className="text-text-secondary flex items-center gap-2 text-sm max-sm:hidden">
                      <LockKeyhole className="size-4" aria-hidden="true" />
                      {localize('com_agents_editor_view_only')}
                    </span>
                    {canChat && !covered && (
                      <span data-agent-start="">
                        <Button type="button" variant="outline" size="sm" onClick={startChat}>
                          {localize('com_agents_start_chat')}
                        </Button>
                      </span>
                    )}
                  </WorkspaceActions>
                )}
                {footer}
              </form>
            </AgentEditorContext.Provider>
            {automation.selection && (
              <AgentEditor
                key={automation.selection.key}
                selection={automation.selection}
                columns={automation.columns.ref}
                onClose={automation.close}
              />
            )}
          </div>
        </div>
      </FormProvider>
    );
  }

  return (
    <FormProvider {...methods}>
      <Leaving isSaving={isSaving} sent={sent} onSaveAndLeave={saveThen} />
      {secretsPage && (
        <PanelTransition id={Panel.secrets}>
          <div className="px-3 pt-2 pb-3">
            <BackButton onClick={closeSecrets} />
            {secretsPage}
          </div>
        </PanelTransition>
      )}
      <form
        id={formId}
        onSubmit={onSubmit}
        className={cn(
          'flex flex-1 scrollbar-gutter-stable flex-col ps-3 pe-1 pt-2 pb-3',
          secretsOpen && 'hidden',
        )}
        aria-label="Agent configuration form"
        data-workspace-editor=""
      >
        <div className="flex-1">
          <div className="flex w-full flex-wrap gap-2">
            <div className="w-full">{agentSelect}</div>
            {agent_id && (
              <div className="flex w-full gap-2">
                {/* The sidebar plays a short gesture on the icons of its controls. This button
                  appears in place as an agent is picked, so its plus stays still. */}
                <Button
                  type="button"
                  variant="outline"
                  className="w-full justify-center"
                  data-icon-motion="off"
                  onClick={startNewAgent}
                  disabled={agentQuery.isInitialLoading}
                  aria-label={localize('com_ui_create_new_agent')}
                >
                  <Plus className="size-theme-icon me-1" aria-hidden="true" />
                  {localize('com_ui_create_new_agent')}
                </Button>
                <Button
                  variant="submit"
                  disabled={
                    !selectionReady || isEphemeralAgent(agent_id) || agentQuery.isInitialLoading
                  }
                  onClick={(e) => {
                    e.preventDefault();
                    handleSelectAgent();
                  }}
                  aria-label={localize('com_ui_select_agent')}
                >
                  {localize('com_ui_select')}
                </Button>
              </div>
            )}
          </div>
          {showSkeleton && <AgentPanelSkeleton />}
          {selectionError}
          {showNotAvailable && (
            <div
              className={
                showChannels
                  ? 'flex w-full justify-center'
                  : 'flex h-[30vh] w-full items-center justify-center'
              }
            >
              <div className="text-center">
                {!showChannels && (
                  <>
                    <h2 className="text-text-primary m-2 text-xl font-semibold">
                      {localize('com_agents_not_available')}
                    </h2>
                    <p className="text-text-secondary">{localize('com_agents_no_access')}</p>
                  </>
                )}
                {agentQuery.data?.id && <ResetApprovals agentId={agentQuery.data.id} />}
              </div>
            </div>
          )}
          <PanelTransition id={activePanel ?? Panel.builder} skipInitial>
            {canEditAgent &&
              selectionReady &&
              !agentQuery.isInitialLoading &&
              activePanel === Panel.model &&
              modelPanel}
            {canEditAgent &&
              selectionReady &&
              !agentQuery.isInitialLoading &&
              activePanel === Panel.builder && (
                <AgentConfig
                  instructionsPromptStatus={instructionsPromptStatus}
                  onRetryInstructionsPrompt={retryInstructionsPrompt}
                  channels={channelsSection}
                  events={eventsSection}
                  remote={remote}
                />
              )}
            {/* Without the editor the builder is not drawn, so a sharer still gets the section here. */}
            {showNotAvailable && channelsSection}
            {showNotAvailable && eventsSection}
            {canEditAgent &&
              selectionReady &&
              !agentQuery.isInitialLoading &&
              activePanel === Panel.advanced && (
                <AdvancedPanel remote={!showsLocalTools(remote, getValues())} />
              )}
          </PanelTransition>
        </div>
        {footer}
      </form>
    </FormProvider>
  );
}
