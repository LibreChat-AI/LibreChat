import mongoose from 'mongoose';
import { AuthType, Constants, extractVariableName } from 'librechat-data-provider';
import {
  logger,
  webSearchAuth,
  webSearchKeys,
  loadWebSearchConfig,
  webSearchUrlApiKeys,
} from '@librechat/data-schemas';
import type { AppConfig, TWebSearchKeys } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { CredentialFingerprintRecord } from '~/credentials';
import {
  credentialMetadataCollection,
  credentialMetadataId,
  credentialNames,
  getCredentialFingerprints,
  getCredentialRuntimeState,
  getLegacyCredentialNames,
  getShortJwtCredentialNames,
} from '~/credentials';
import { checkFilterActions, checkMessageFilterNames } from '~/protection/startup';
import { checkDocumentService } from '~/files/documents/service';
import { configureImageCredentials } from '~/files/credentials';
import { SERVICE_REQUEST_TIMEOUT_MS } from '~/utils/timeouts';
import { checkRangeSettings } from '../middleware/range';
import { lacksVisualsAddress } from '~/exhibit/visuals';
import { isEnabled, checkEmailConfig } from '~/utils';
import { configureHashPool } from '~/auth/hashing';
import { checkLdapTransport } from '~/auth/ldap';
import { handleRateLimits } from './limits';
import { isRagEnabled } from '~/files/rag';

interface CredentialMetadata {
  _id: string;
  fingerprints: Partial<CredentialFingerprintRecord>;
  createdAt: Date;
}

const deprecatedVariables = [
  {
    key: 'CHECK_BALANCE',
    description:
      'Please use the `balance` field in the `librechat.yaml` config file instead.\nMore info: https://librechat.ai/docs/configuration/librechat_yaml/object_structure/balance#overview',
  },
  {
    key: 'START_BALANCE',
    description:
      'Please use the `balance` field in the `librechat.yaml` config file instead.\nMore info: https://librechat.ai/docs/configuration/librechat_yaml/object_structure/balance#overview',
  },
  {
    key: 'GOOGLE_API_KEY',
    description:
      'Please use the `GOOGLE_SEARCH_API_KEY` environment variable for the Google Search Tool instead.',
  },
];

export const deprecatedAzureVariables: {
  key: string;
  description: string;
}[] = [
  /* "related to" precedes description text */
  { key: 'AZURE_OPENAI_DEFAULT_MODEL', description: 'setting a default model' },
  { key: 'AZURE_OPENAI_MODELS', description: 'setting models' },
  {
    key: 'AZURE_USE_MODEL_AS_DEPLOYMENT_NAME',
    description: 'using model names as deployment names',
  },
  { key: 'AZURE_API_KEY', description: 'setting a single Azure API key' },
  { key: 'AZURE_OPENAI_API_INSTANCE_NAME', description: 'setting a single Azure instance name' },
  {
    key: 'AZURE_OPENAI_API_DEPLOYMENT_NAME',
    description: 'setting a single Azure deployment name',
  },
  { key: 'AZURE_OPENAI_API_VERSION', description: 'setting a single Azure API version' },
  {
    key: 'AZURE_OPENAI_API_COMPLETIONS_DEPLOYMENT_NAME',
    description: 'setting a single Azure completions deployment name',
  },
  {
    key: 'AZURE_OPENAI_API_EMBEDDINGS_DEPLOYMENT_NAME',
    description: 'setting a single Azure embeddings deployment name',
  },
  {
    key: 'PLUGINS_USE_AZURE',
    description: 'using Azure for Plugins',
  },
];

export const conflictingAzureVariables: {
  key: string;
}[] = [
  {
    key: 'INSTANCE_NAME',
  },
  {
    key: 'DEPLOYMENT_NAME',
  },
];

/**
 * Checks the password reset configuration for security issues.
 */
function checkPasswordReset() {
  const emailEnabled = checkEmailConfig();
  const passwordResetAllowed = isEnabled(process.env.ALLOW_PASSWORD_RESET);

  if (!emailEnabled && passwordResetAllowed) {
    logger.warn(
      `❗❗❗

      Password reset is enabled with \`ALLOW_PASSWORD_RESET\` but email service is not configured.
      
      This setup is insecure as password reset links will be issued with a recognized email.
      
      Please configure email service for secure password reset functionality.
      
      https://www.librechat.ai/docs/configuration/authentication/email

      ❗❗❗`,
    );
  }
}

/**
 * Checks environment variables for default secrets and deprecated variables.
 * Logs warnings for any default secret values being used and for usage of deprecated variables.
 * Advises on replacing default secrets and updating deprecated variables.
 * @param {Object} options
 * @param {Function} options.isEnabled - Function to check if a feature is enabled
 * @param {Function} options.checkEmailConfig - Function to check email configuration
 */
export function checkVariables(): void {
  const legacyNames = getLegacyCredentialNames();
  for (const key of legacyNames) {
    logger.warn(
      `Legacy default value for ${key} is being used. Generate and configure a unique value.`,
    );
  }

  const shortJwtNames = getShortJwtCredentialNames().filter((key) => !legacyNames.includes(key));
  for (const key of shortJwtNames) {
    logger.warn(
      `[credentials] ${key} is shorter than the recommended minimum length. Generate and configure a longer random value (for example, with \`openssl rand -hex 32\`).`,
    );
  }

  if (legacyNames.length > 0) {
    logger.info(
      'Replace legacy credential defaults before exposing this instance to untrusted users.',
    );
    logger.info(`\u200B

    Generate unique values with a cryptographically secure random source, for example:
    openssl rand -hex 32
    openssl rand -hex 16 for CREDS_IV

    For more guidance, see:
    https://www.librechat.ai/toolkit/creds_generator

    \u200B`);
  }

  const runtimeState = getCredentialRuntimeState();
  if (runtimeState?.missingFromEnvironment.length && !runtimeState.persistenceFailed) {
    const temporaryNames = runtimeState.missingFromEnvironment.filter(
      (name) => runtimeState.sources[name] === 'temporary',
    );
    if (temporaryNames.length > 0) {
      logger.warn(
        `[credentials] No configured value was found for ${temporaryNames.join(', ')}. ` +
          `Temporary credentials from ${runtimeState.filePath} are being used.`,
      );
    }
  }

  if (runtimeState?.persistenceFailed) {
    logger.warn(
      '[credentials] Temporary credentials could not be persisted. Existing sessions and encrypted data may become inaccessible after restart.',
    );
  }

  deprecatedVariables.forEach(({ key, description }) => {
    if (process.env[key]) {
      logger.warn(`The \`${key}\` environment variable is deprecated. ${description}`);
    }
  });

  checkPasswordReset();
  checkLdapTransport();
}

/**
 * Compares active credential fingerprints with the database marker. The marker contains hashes
 * only, allowing a new instance to establish its identity without storing secret values.
 */
export async function checkCredentialDatabase(): Promise<void> {
  /** A process that signs nobody in has no login secrets, so it is not one to record or compare. */
  if (!process.env.JWT_SECRET && !process.env.JWT_REFRESH_SECRET) {
    return;
  }
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return;
  }

  const User = mongoose.models.User;
  if (!User) {
    return;
  }

  try {
    const collection = mongoose.connection.db.collection<CredentialMetadata>(
      credentialMetadataCollection,
    );
    const [existingUser, existingMetadata] = await Promise.all([
      User.exists({}).exec(),
      collection.findOne({ _id: credentialMetadataId }),
    ]);
    const hasUsers = existingUser !== null;
    let metadata = existingMetadata;

    if (!metadata) {
      if (!hasUsers) {
        const activeFingerprints = getCredentialFingerprints();
        let upserted = false;
        try {
          const result = await collection.updateOne(
            { _id: credentialMetadataId },
            {
              $setOnInsert: {
                _id: credentialMetadataId,
                fingerprints: activeFingerprints,
                createdAt: new Date(),
              },
            },
            { upsert: true },
          );
          upserted = result.upsertedCount === 1;
        } catch (upsertError) {
          if ((upsertError as { code?: unknown })?.code !== 11000) {
            throw upsertError;
          }
        }
        metadata = await collection.findOne({ _id: credentialMetadataId });
        if (upserted) {
          logger.info(
            '[credentials] New database detected. Credential fingerprints were recorded for future key-drift checks.',
          );
        }
      } else {
        logger.warn(
          '[credentials] Existing database has no credential fingerprint record. The active credentials may not match existing JWTs or encrypted records; provide the original values or use a controlled credential migration before rotating them.',
        );
        return;
      }
    }

    const fingerprints = metadata?.fingerprints ?? {};
    const activeFingerprints = getCredentialFingerprints();
    const mismatchedNames: string[] = [];
    const matchingNames: string[] = [];
    for (const name of credentialNames) {
      if (!fingerprints[name]) {
        mismatchedNames.push(name);
        continue;
      }
      if (fingerprints[name] === activeFingerprints[name]) {
        matchingNames.push(name);
      } else {
        mismatchedNames.push(name);
      }
    }

    if (mismatchedNames.length === 0) {
      return;
    }

    let mismatchDetail = ' Another startup instance may be using different temporary credentials.';
    if (matchingNames.length > 0) {
      mismatchDetail = ` ${matchingNames.join(', ')} still match, which indicates mixed credential versions.`;
    } else if (hasUsers) {
      mismatchDetail = ' Existing encrypted records or JWTs may require the previous values.';
    }

    logger.warn(
      `[credentials] Active fingerprints for ${mismatchedNames.join(', ')} do not match the database credential record.` +
        mismatchDetail +
        ' Do not overwrite the database marker; migrate the affected records and rotate all credentials together.',
    );
  } catch (error) {
    logger.warn('[credentials] Unable to inspect database credential metadata:', error);
  }
}

/**
 * Probes the RAG health endpoint when configured.
 */
export async function checkHealth(): Promise<void> {
  const url = process.env.RAG_API_URL;
  if (!isRagEnabled(url)) {
    return;
  }

  try {
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
    });
    if (response?.ok && response?.status === 200) {
      logger.info(`RAG API is running and reachable at ${url}.`);
    }
  } catch {
    logger.warn(
      `RAG API is either not running or not reachable at ${url}, you may experience errors with file uploads.`,
    );
  }
}

/**
 * Checks for the usage of deprecated and conflicting Azure variables.
 * Logs warnings for any deprecated or conflicting environment variables found, indicating potential issues with `azureOpenAI` endpoint configuration.
 */
function checkAzureVariables() {
  deprecatedAzureVariables.forEach(({ key, description }) => {
    if (process.env[key]) {
      logger.warn(
        `The \`${key}\` environment variable (related to ${description}) should not be used in combination with the \`azureOpenAI\` endpoint configuration, as you will experience conflicts and errors.`,
      );
    }
  });

  conflictingAzureVariables.forEach(({ key }) => {
    if (process.env[key]) {
      logger.warn(
        `The \`${key}\` environment variable should not be used in combination with the \`azureOpenAI\` endpoint configuration, as you may experience with the defined placeholders for mapping to the current model grouping using the same name.`,
      );
    }
  });
}

function checkCustomVisuals(appConfig: AppConfig): void {
  if (lacksVisualsAddress(appConfig)) {
    logger.warn(
      '`custom_visuals` is in `endpoints.agents.capabilities`, but `exhibits.origin.url` is not set or cannot be used. Models are not told about custom visuals, and those in chats are shown as text.',
    );
  }
}

export function checkInterfaceConfig(appConfig: AppConfig): void {
  const interfaceConfig = appConfig.interfaceConfig;
  let i = 0;
  const logSettings = () => {
    // log interface object and model specs object (without list) for reference
    logger.warn(`\`interface\` settings:\n${JSON.stringify(interfaceConfig, null, 2)}`);
    logger.warn(
      `\`modelSpecs\` settings:\n${JSON.stringify(
        { ...(appConfig?.modelSpecs ?? {}), list: undefined },
        null,
        2,
      )}`,
    );
  };

  // warn about config.modelSpecs.prioritize if true and presets are enabled, that default presets will conflict with prioritizing model specs.
  if (appConfig?.modelSpecs?.prioritize && interfaceConfig?.presets) {
    logger.warn(
      "Note: Prioritizing model specs can conflict with default presets if a default preset is set. It's recommended to disable presets from the interface or disable use of a default preset.",
    );
    if (i === 0) i++;
  }

  // warn about config.modelSpecs.enforce if true and if any of these, modelSelect, presets, or parameters are enabled, that enforcing model specs can conflict with these options.
  if (
    appConfig?.modelSpecs?.enforce &&
    (interfaceConfig?.modelSelect || interfaceConfig?.presets || interfaceConfig?.parameters)
  ) {
    logger.warn(
      "Note: Enforcing model specs can conflict with the interface options: modelSelect, presets, and parameters. It's recommended to disable these options from the interface or disable enforcing model specs.",
    );
    if (i === 0) i++;
  }
  // warn if enforce is true and prioritize is not, that enforcing model specs without prioritizing them can lead to unexpected behavior.
  if (appConfig?.modelSpecs?.enforce && !appConfig?.modelSpecs?.prioritize) {
    logger.warn(
      "Note: Enforcing model specs without prioritizing them can lead to unexpected behavior. It's recommended to enable prioritizing model specs if enforcing them.",
    );
    if (i === 0) i++;
  }

  if (i > 0) {
    logSettings();
  }
}

/**
 * Performs startup checks including environment variable validation and health checks.
 * This should be called during application startup before initializing services.
 * @param [appConfig] - The application configuration object.
 */
export async function performStartupChecks(appConfig?: AppConfig): Promise<void> {
  checkVariables();
  await checkCredentialDatabase();
  if (appConfig?.endpoints?.azureOpenAI) {
    checkAzureVariables();
  }
  if (appConfig) {
    checkInterfaceConfig(appConfig);
    checkCustomVisuals(appConfig);
    checkFilterActions(appConfig.filters);
    checkMessageFilterNames(appConfig.messageFilter);
  }
  if (appConfig?.config) {
    checkConfig(appConfig.config);
  }
  if (appConfig?.config?.webSearch) {
    checkWebSearchConfig(appConfig.config.webSearch);
  }
  if (appConfig?.config?.rateLimits) {
    handleRateLimits(appConfig.config.rateLimits);
  }
  checkRangeSettings(process.env);
  configureHashPool(appConfig?.config?.passwordHashing);
  await configureImageCredentials(appConfig?.fileConfig?.imageGeneration?.contentCredentials);
  /* Not awaited: the service may start after LibreChat, which works without it. */
  void checkDocumentService();
  await checkHealth();
}

/**
 * Performs basic checks on the loaded config object.
 * @param config - The loaded custom configuration.
 */
export function checkConfig(config: Partial<TCustomConfig>): void {
  if (config.version !== Constants.CONFIG_VERSION) {
    logger.info(
      `\nOutdated Config version: ${config.version}
Latest version: ${Constants.CONFIG_VERSION}

      Check out the Config changelogs for the latest options and features added.

      https://www.librechat.ai/changelog\n\n`,
    );
  }
}

const WEB_SEARCH_DOCS_URL = 'https://www.librechat.ai/docs/configuration/librechat_yaml/web_search';

/** Whether a service cannot run without `field`; a required URL has no provider default. */
function isRequiredWebSearchField(field: TWebSearchKeys): boolean {
  return Object.values(webSearchAuth).some((services: Record<string, Record<string, number>>) =>
    Object.values(services).some((fields) => fields[field] === 1),
  );
}

/**
 * Whether a `${VAR}` reference supplies a key from outside config: the
 * operator's environment value, or each user's saved key when the variable is
 * `user_provided`.
 */
function readsOutsideKey(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const varName = extractVariableName(value);
  return !!(varName && process.env[varName]?.trim());
}

/**
 * Explains a web search value that is not a `${VAR}` reference. Such values are
 * used as written, so this only flags what an operator may not expect, and it
 * never repeats the value itself.
 */
function getLiteralValueWarning(
  key: TWebSearchKeys,
  value: string,
  runtimeConfig: TCustomConfig['webSearch'],
): string | null {
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  if (trimmed === AuthType.USER_PROVIDED) {
    return `Web search ${key} is "user_provided", which web search does not read. To let users supply it, reference an environment variable set to user_provided instead: ${key}: "\${YOUR_ENV_VAR_NAME}".`;
  }
  const apiKey = webSearchUrlApiKeys.get(key);
  if (apiKey != null) {
    if (!readsOutsideKey(runtimeConfig?.[apiKey])) {
      return null;
    }
    const outcome = isRequiredWebSearchField(key)
      ? `requests to ${key} carry no ${apiKey}`
      : `${key} is ignored and ${apiKey} goes to the provider's default URL`;
    return `Web search ${key} is set in librechat.yaml, but ${apiKey} comes from the environment or from each user's saved key, and neither is sent to a URL set in config: ${outcome}. Reference ${key} from the environment as well, or set ${apiKey} in librechat.yaml.`;
  }
  if (key.endsWith('ApiKey')) {
    return `Web search ${key} holds a literal credential in librechat.yaml, used for every user's searches. Prefer an environment variable reference so the secret stays out of the file: ${key}: "\${YOUR_ENV_VAR_NAME}".`;
  }
  return null;
}

/**
 * Logs how each web search value in librechat.yaml resolves: debug lines for
 * environment variable references, and warnings for literal values that are
 * ignored, shared as credentials, or kept from an API key that config does not
 * store (an environment key or a user's saved key).
 * @param webSearchConfig - The loaded web search configuration object.
 */
export function checkWebSearchConfig(
  webSearchConfig?: Partial<TCustomConfig['webSearch']> | null,
): void {
  if (!webSearchConfig) {
    return;
  }

  /** Fields librechat.yaml leaves out fall back to their default `${VAR}` references at runtime. */
  const runtimeConfig = loadWebSearchConfig(webSearchConfig);
  for (const key of webSearchKeys) {
    const value = webSearchConfig[key];
    if (typeof value !== 'string') {
      continue;
    }

    const varName = extractVariableName(value);
    if (varName) {
      if (process.env[varName]) {
        logger.debug(`Web search ${key}: Using environment variable ${varName} with value set`);
      } else {
        logger.debug(
          `Web search ${key}: Using environment variable ${varName} (not set in environment, user provided value)`,
        );
      }
      continue;
    }

    const warning = getLiteralValueWarning(key, value, runtimeConfig);
    if (warning) {
      logger.warn(`❗ ${warning}\n\nMore info: ${WEB_SEARCH_DOCS_URL}`);
    }
  }
}
