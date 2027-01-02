import {
  EModelEndpoint,
  defaultSocialLogins,
  resolveMCPAppsPolicy,
  DEFAULT_MCP_APP_CSP_LIMITS,
} from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CloudFrontFullConfig } from '~/cdn/cloudfront';
import {
  resolveCodeEnvironmentMoveCapabilities,
  resolveCodeEnvironmentTransitionVersion,
  resolveCodeWorkspaceInheritanceCapability,
} from '~/code/config';
import { getConversationTitleCapabilities, getUrlPromptCapabilities } from '~/conversations/rename';
import { excludeHiddenModelSpecs, sanitizeModelSpecs } from '~/modelSpecs';
import { resolveCompactionCapabilities } from '~/agents/queuedCompaction';
import { resolveCodeEnvironmentDecisionVersion } from '~/code/protocol';
import { resolveHandoffCapability } from '~/conversations/handoffHttp';
import { getBalanceConfig, getEndpointsDropParamsMap } from './config';
import { resolvePullRequestCapabilities } from '~/pulls/capabilities';
import { resolveTitleTiming } from '~/endpoints/config/providers';
import { isFileSnapshotEnabled } from '~/shared-links/config';
import { isLangfuseFanoutEnabled } from '~/langfuse/policy';
import { eventsCapabilities } from '~/agents/events/setup';
import { isFileSearchOffered } from '~/agents/chat/search';
import { publicLinkCapabilities } from '~/exhibit/public';
import { exhibitCapabilities } from '~/exhibit/service';
import { getClientLimits } from '~/clientlimits/client';
import { customVisualsOf } from '~/exhibit/visuals';
import { withSafePolicyLinks } from './interface';
import { isEnabled } from '~/utils/common';

export interface StartupSettingsOptions {
  env: NodeJS.ProcessEnv;
  sharedLinksEnabled: boolean;
  sharePointFilePickerEnabled: boolean;
  cloudFront: Readonly<CloudFrontFullConfig> | null;
}

/** The config's own values are partly filled, so these fields keep the types they have there. */
export type StartupSettings = Partial<
  Omit<TStartupConfig, 'interface' | 'turnstile' | 'modelSpecs' | 'balance'>
> &
  Pick<AppConfig, 'modelSpecs'> & {
    interface: AppConfig['interfaceConfig'];
    turnstile: AppConfig['turnstileConfig'];
    balance: ReturnType<typeof getBalanceConfig>;
  };

function resolveWebSearch(config: AppConfig): Pick<TStartupConfig, 'webSearch'> {
  const { searchProvider, scraperProvider, rerankerType } = config.webSearch ?? {};
  if (!searchProvider && !scraperProvider && !rerankerType) {
    return {};
  }
  return {
    webSearch: {
      ...(searchProvider && { searchProvider }),
      ...(scraperProvider && { scraperProvider }),
      ...(rerankerType && { rerankerType }),
    },
  };
}

function resolveCloudFront(
  config: StartupSettingsOptions['cloudFront'],
): Pick<TStartupConfig, 'cloudFront'> {
  if (
    config?.imageSigning !== 'cookies' ||
    !config.domain ||
    !config.cookieDomain ||
    !config.privateKey ||
    !config.keyPairId
  ) {
    return {};
  }
  return {
    cloudFront: {
      cookieRefresh: { endpoint: '/api/auth/cloudfront/refresh', domain: config.domain },
    },
  };
}

/**
 * The signed-in startup fields that depend on the environment and the config alone, without the
 * request. The settings code tabs compare covers this result too, so a switch added here reaches
 * the tabs that are already open.
 */
export function buildStartupSettings(
  config: AppConfig,
  { env, cloudFront, sharedLinksEnabled, sharePointFilePickerEnabled }: StartupSettingsOptions,
): StartupSettings {
  const codeEnvironmentDecisionVersion = resolveCodeEnvironmentDecisionVersion(
    env.CODE_ENVIRONMENT_DECISION_VERSION,
  );
  const codeEnvironmentTransitionVersion = resolveCodeEnvironmentTransitionVersion(config);
  const sandbox = config.mcpAppSandbox;

  return {
    ...resolveHandoffCapability(config),
    ...getConversationTitleCapabilities(config.interfaceConfig),
    sharedLinksSnapshotFilesEnabled: sharedLinksEnabled && isFileSnapshotEnabled(config),
    socialLogins: config.registration?.socialLogins ?? defaultSocialLogins,
    projects: config.projects,
    interface: withSafePolicyLinks(config.interfaceConfig),
    ...getUrlPromptCapabilities(config.interfaceConfig),
    titleGenerationTiming: resolveTitleTiming({
      appConfig: config,
      endpoint: EModelEndpoint.agents,
    }),
    turnstile: config.turnstileConfig,
    modelSpecs: sanitizeModelSpecs(excludeHiddenModelSpecs(config.modelSpecs)),
    balance: getBalanceConfig(config),
    bundlerURL: env.SANDPACK_BUNDLER_URL,
    staticBundlerURL: env.SANDPACK_STATIC_BUNDLER_URL,
    sharePointFilePickerEnabled,
    sharePointBaseUrl: env.SHAREPOINT_BASE_URL,
    sharePointPickerSharePointScope: env.SHAREPOINT_PICKER_SHAREPOINT_SCOPE,
    conversationImportMaxFileSize: env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES
      ? parseInt(env.CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES, 10)
      : 0,
    langfuseFanoutEnabled: isLangfuseFanoutEnabled(),
    insightsEnabled: isEnabled(env.ENABLE_INSIGHTS),
    /** Lets the client skip the pull request lookup entirely when the feature is off. */
    ...resolvePullRequestCapabilities(config, env),
    /** Lets the client skip asking who may set agent events up when they are off. */
    ...eventsCapabilities(config.endpoints?.[EModelEndpoint.agents]?.events),
    ...exhibitCapabilities(config),
    ...publicLinkCapabilities(config, env),
    customVisuals: customVisualsOf(config, env),
    ...resolveCompactionCapabilities(config),
    ...(codeEnvironmentDecisionVersion != null ? { codeEnvironmentDecisionVersion } : {}),
    mcpApps: resolveMCPAppsPolicy(
      config.mcpSettings?.apps,
      sandbox ?? DEFAULT_MCP_APP_CSP_LIMITS,
      sandbox?.maxPersistedAppBytes,
      sandbox?.maxAdmissionRequestsPerMinute,
      sandbox?.url,
      sandbox?.maxActiveViews,
      sandbox?.maxActionPreviewChars,
      sandbox?.operationLimits,
    ),
    ...resolveCodeEnvironmentMoveCapabilities(config),
    ...resolveCodeWorkspaceInheritanceCapability(env.CODE_ENVIRONMENT_DECISION_VERSION),
    ...(codeEnvironmentTransitionVersion != null ? { codeEnvironmentTransitionVersion } : {}),
    ...resolveCloudFront(cloudFront),
    clientLimits: getClientLimits(config.config?.clientLimits),
    fileSearchOffered: isFileSearchOffered(config, {
      url: env.RAG_API_URL,
      fullContext: env.RAG_USE_FULL_CONTEXT,
    }),
    fileUploadSseEnabled: isEnabled(env.FILE_UPLOAD_SSE_ENABLED),
    endpointsDropParamsMap: getEndpointsDropParamsMap(config.endpoints),
    ...resolveWebSearch(config),
  };
}
