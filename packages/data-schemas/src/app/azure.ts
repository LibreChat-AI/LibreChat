import {
  EModelEndpoint,
  validateAzureGroups,
  mapModelToAzureConfig,
} from 'librechat-data-provider';
import type {
  TAzureConfig,
  TCustomConfig,
  TValidatedAzureConfig,
  TAzureConfigValidationResult,
} from 'librechat-data-provider';
import logger from '~/config/winston';

/** A field of the resolved Azure config that its `groups` decide. */
export type AzureResolvedGroupField = 'groupMap' | 'modelGroupMap' | 'modelNames';

/**
 * The fields of the resolved Azure config that its `groups` decide, which the Azure clients,
 * and model lists read. A config override's `groups` resolve to them as
 * librechat.yaml's do ({@link resolveAzureGroups}).
 */
export const AZURE_RESOLVED_GROUP_FIELDS: readonly AzureResolvedGroupField[] = [
  'groupMap',
  'modelGroupMap',
  'modelNames',
];

/** The fields of a resolved Azure config its `groups` decide ({@link AZURE_RESOLVED_GROUP_FIELDS}). */
export type AzureGroupResolution = Pick<TAzureConfigValidationResult, AzureResolvedGroupField>;

/** What Azure `groups` resolve to where none are left: no group or model. */
export function getEmptyAzureResolution(): AzureGroupResolution {
  return {
    groupMap: {},
    modelGroupMap: {},
    modelNames: [],
  };
}

/**
 * An Azure config with each field its groups resolve to that it lacks resolved to none
 * ({@link getEmptyAzureResolution}), and the fields it lacked. An Azure endpoint is served without
 * them where a layer recreates it after a tombstone removed it with everything its groups resolved
 * to (a tombstone of the endpoint or of `endpoints`), or where only a layer defines it, without
 * groups that resolve: no groups are left for it. Their absence would read differently: the model
 * lists fall back to the environment's default Azure models, which the Azure client cannot map to
 * a group. `config` is returned itself when it lacks none.
 */
export function completeAzureResolution<T extends Partial<AzureGroupResolution>>(
  config: T,
): { config: T; completed: AzureResolvedGroupField[] } {
  const completed = AZURE_RESOLVED_GROUP_FIELDS.filter((field) => config[field] == null);
  if (completed.length === 0) {
    return { config, completed };
  }
  const empty = getEmptyAzureResolution();
  const filled = Object.fromEntries(completed.map((field) => [field, empty[field]]));
  return { config: { ...config, ...filled }, completed };
}

/** The maps of a resolved Azure config that say which group serves a model. */
type AzureModelMaps = Partial<Pick<TValidatedAzureConfig, 'groupMap' | 'modelGroupMap'>>;

/**
 * The name of the group that serves `modelName`: the one `modelGroupMap` maps it to, when
 * `groupMap` holds that group and the group lists the model. Values an override wrote in any
 * shape are read defensively.
 */
function getServingGroupName(maps: AzureModelMaps, modelName: unknown): string | undefined {
  if (typeof modelName !== 'string' || maps.modelGroupMap == null) {
    return undefined;
  }
  const groupName = maps.modelGroupMap[modelName]?.group;
  const group = typeof groupName === 'string' ? maps.groupMap?.[groupName] : undefined;
  const models = group?.models;
  return models != null &&
    typeof models === 'object' &&
    Object.prototype.hasOwnProperty.call(models, modelName)
    ? groupName
    : undefined;
}

/**
 * Resolves Azure `groups` into the maps the Azure clients read (`groupMap`, `modelGroupMap`), the
 * models they serve. The groups are validated here, so any value
 * is accepted: a malformed list, or a structural problem (a duplicate group or model, a group
 * without an instance, a serverless one without a base URL), is reported in `errors` with
 * `isValid: false`. The per-model settings each request resolves are not checked.
 */
export function resolveAzureGroups(groups: unknown): TAzureConfigValidationResult {
  return validateAzureGroups(groups);
}

/**
 * {@link resolveAzureGroups}, also refusing groups a request could not be built from, as
 * `azureConfigSetup` refuses them in librechat.yaml at startup: a model whose group lacks the
 * instance, deployment name or version it needs, or a `${VAR}` reference no environment variable
 * answers. Only the models of `checked` groups are tried (every group's without it): groups
 * librechat.yaml alone defines passed at startup. The first such problem is added to `errors`,
 * with `isValid: false`.
 */
export function resolveServedAzureGroups(
  groups: unknown,
  checked?: ReadonlySet<string>,
): TAzureConfigValidationResult {
  const resolved = resolveAzureGroups(groups);
  if (!resolved.isValid) {
    return resolved;
  }
  const { modelGroupMap, groupMap } = resolved;
  for (const modelName of resolved.modelNames) {
    const group = modelGroupMap[modelName]?.group;
    if (checked != null && (group == null || !checked.has(group))) {
      continue;
    }
    try {
      mapModelToAzureConfig({ modelName, modelGroupMap, groupMap });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ...resolved, isValid: false, errors: [...resolved.errors, message] };
    }
  }
  return resolved;
}

/**
 * A `groups` item as the Azure clients read it once resolved (a `groupMap` entry): its fields
 * with the defaults `validateAzureGroups` gives them, without its `group` name. Unknown fields
 * stay, so a key's companions (`apiKeyPreview`, `apiKeyBinding`) travel with it.
 */
export function toAzureGroupMapEntry(item: Record<string, unknown>): Record<string, unknown> {
  const {
    group: _group,
    instanceName = '',
    deploymentName = '',
    version = '',
    baseURL = '',
    serverless = false,
    ...rest
  } = item;
  return { ...rest, instanceName, deploymentName, version, baseURL, serverless };
}

/** Narrow model overrides to deployments the resolved Azure groups actually serve. */
export function narrowAzureServedModels<T extends AzureModelMaps & { modelNames?: string[] }>(
  config: T,
): { config: T; narrowed: boolean } {
  const models = config.modelNames;
  if (models === undefined) {
    return { config, narrowed: false };
  }
  const served = Array.isArray(models)
    ? models.filter((model) => getServingGroupName(config, model) != null)
    : [];
  if (Array.isArray(models) && models.length === served.length) {
    return { config, narrowed: false };
  }
  return { config: { ...config, modelNames: served }, narrowed: true };
}

/**
 * Sets up the Azure OpenAI configuration from the config (`librechat.yaml`) file.
 * @param config - The loaded custom configuration.
 * @returns The Azure OpenAI configuration.
 */
export function azureConfigSetup(config: Partial<TCustomConfig>): TAzureConfig {
  const azureConfig = config.endpoints?.[EModelEndpoint.azureOpenAI];
  if (!azureConfig) {
    throw new Error('Azure OpenAI configuration is missing.');
  }
  const { groups, ...azureConfiguration } = azureConfig;
  const resolved = resolveAzureGroups(groups);
  const { isValid, modelNames, modelGroupMap, groupMap, errors } = resolved;

  if (!isValid) {
    const errorString = errors.join('\n');
    const errorMessage = 'Invalid Azure OpenAI configuration:\n' + errorString;
    logger.error(errorMessage);
    throw new Error(errorMessage);
  }

  for (const modelName of modelNames) {
    mapModelToAzureConfig({ modelName, modelGroupMap, groupMap });
  }

  return {
    errors,
    isValid,
    groupMap,
    modelNames,
    modelGroupMap,
    ...azureConfiguration,
  };
}
