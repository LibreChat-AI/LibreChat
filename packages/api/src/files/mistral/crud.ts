import * as fs from 'fs';
import * as path from 'path';
import FormData from 'form-data';
import { STATUS_CODES } from 'node:http';
import { logger } from '@librechat/data-schemas';
import {
  FileSources,
  envVarRegex,
  extractEnvVariable,
  extractVariableName,
} from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';
import type { AxiosRequestConfig } from 'axios';
import type {
  MistralFileUploadResponse,
  MistralSignedUrlResponse,
  MistralOCRUploadResult,
  OCRResultPage,
  OCRResult,
  OCRImage,
} from '~/types';
import type { OCRAuthParams, OCRAuthResult } from './auth';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { TurnCaller } from '~/agents/scope';
import {
  getOutboundTimeout,
  outboundRequestBudget,
  getOutboundTimeoutMs,
  DEFAULT_OUTBOUND_TIMEOUTS_MS,
} from '~/utils/timeouts';
import { applySSRFSafeAgentIfDirect, createSSRFSafeNodeProxyAgent } from '~/auth/agent';
import { decryptConfigSecret, isEncryptedSecretPayload } from '~/admin/secrets';
import { applyAxiosProxyConfig, getProxyUrlForUrl } from '~/utils/proxy';
import { EmptyExtractedTextError } from '~/files/upload/errors';
import { hasUsableExtractedText } from '~/files/extract';
import { hasActiveFilePolicy } from '~/protection/files';
import { REFUSED_ADDRESS } from '~/endpoints/address';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isClientDisconnect } from '~/utils/streams';
import { createAxiosInstance } from '~/utils/axios';
import { readFileAsBuffer } from '~/utils/files';
import { loadServiceKey } from '~/utils/key';

const axios = createAxiosInstance();
const DEFAULT_MISTRAL_BASE_URL = 'https://api.mistral.ai/v1';
const DEFAULT_MISTRAL_MODEL = 'mistral-ocr-latest';
const MAX_MISTRAL_UPLOAD_RESPONSE_BYTES = 128 * 1024;

/** Helper type for auth configuration */
interface AuthConfig {
  apiKey: string;
  baseURL: string;
}

/** Helper type for Google service account */
interface GoogleServiceAccount {
  client_email?: string;
  private_key?: string;
  project_id?: string;
}

/** Helper type for OCR request context */
interface OCRContext {
  signal?: AbortSignal;
  req: TurnCaller;
  file: Express.Multer.File;
  loadOCRAuthValues: (params: OCRAuthParams) => Promise<OCRAuthResult>;
}

const OCR_TRANSPORT_REASONS: Record<string, string> = {
  ECONNREFUSED: 'Connection refused',
  ENOTFOUND: 'Host not found',
  EAI_AGAIN: 'DNS lookup failed',
  ETIMEDOUT: 'Request timed out',
  ECONNABORTED: 'Request timed out',
  ECONNRESET: 'Connection reset',
  ERR_CANCELED: 'Request canceled',
  ERR_NETWORK: 'Network error',
  ERR_BAD_REQUEST: 'Bad request',
  ERR_BAD_RESPONSE: 'Bad response',
  ERR_FR_MAX_BODY_LENGTH_EXCEEDED: 'Response size limit exceeded',
  ERR_BAD_OPTION_VALUE: 'Invalid request option',
  ESSRF: 'Blocked address',
  PLUGIN_AUTH_NOT_FOUND: 'Missing OCR credentials',
};

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

interface OCRErrorMetadata extends SafeErrorMetadata {
  readonly code?: string;
  readonly reason?: string;
}

class OCRProviderError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly reason?: string;
  readonly timeoutMessage?: string;
  readonly disconnected?: boolean;

  constructor(
    message: string,
    metadata: OCRErrorMetadata,
    options?: { timeoutMessage?: string; disconnected?: boolean },
  ) {
    super(message);
    this.status = metadata.status;
    this.code = metadata.code;
    this.reason = metadata.reason;
    this.timeoutMessage = options?.timeoutMessage;
    this.disconnected = options?.disconnected;
  }
}

function getOCRErrorMetadata(error: unknown): OCRErrorMetadata {
  if (error instanceof OCRProviderError) {
    return {
      type: 'Error',
      ...(error.status !== undefined && { status: error.status }),
      ...(error.code !== undefined && { code: error.code }),
      ...(error.reason !== undefined && { reason: error.reason }),
    };
  }
  const base = getSafeErrorMetadata(error);
  if (error == null || typeof error !== 'object') {
    return base;
  }
  const rawCode = (error as { code?: unknown }).code;
  const code =
    typeof rawCode === 'string' && SAFE_ERROR_CODE_PATTERN.test(rawCode) ? rawCode : undefined;
  const timeout = getOutboundTimeout(error);
  const reason =
    timeout?.message ??
    (base.status !== undefined ? STATUS_CODES[base.status] : undefined) ??
    (isClientDisconnect(error) ? 'Client disconnected' : undefined) ??
    (code !== undefined ? OCR_TRANSPORT_REASONS[code] : undefined);
  return {
    ...base,
    ...(code !== undefined && { code }),
    ...(reason !== undefined && { reason }),
  };
}

function formatOCRErrorMessage(message: string, metadata: OCRErrorMetadata): string {
  const details: string[] = [];
  if (metadata.status !== undefined) {
    details.push(`status=${metadata.status}`);
  }
  if (metadata.code !== undefined) {
    details.push(`error_code=${metadata.code}`);
  }
  if (metadata.reason !== undefined) {
    details.push(`reason=${metadata.reason}`);
  }
  return details.length > 0 ? `${message} (${details.join(', ')})` : message;
}

function logOCRError(
  message: string,
  error: unknown,
): { metadata: OCRErrorMetadata; timeoutMessage?: string; disconnected?: boolean } {
  const metadata = getOCRErrorMetadata(error);
  const disconnected =
    error instanceof OCRProviderError ? error.disconnected === true : isClientDisconnect(error);
  /** The budget message names only the config key, so it is safe to keep. */
  const timeoutMessage =
    error instanceof OCRProviderError ? error.timeoutMessage : getOutboundTimeout(error)?.message;

  if (disconnected) {
    logger.debug(`${message} Client disconnected`);
  } else if (timeoutMessage) {
    logger.warn(`${message} ${timeoutMessage}`);
  } else {
    logger.error(formatOCRErrorMessage(message, metadata), metadata);
  }
  return { metadata, timeoutMessage, disconnected };
}

function configureMistralTransport(
  config: AxiosRequestConfig,
  url: string,
  allowedAddresses?: string[] | null,
): void {
  const proxy = getProxyUrlForUrl(url);
  config.proxy = false;
  if (proxy) {
    config.httpAgent = config.httpsAgent = createSSRFSafeNodeProxyAgent(proxy, allowedAddresses);
  }
  applySSRFSafeAgentIfDirect(config, url, allowedAddresses);
}

/**
 * Uploads a document to Mistral API using file streaming to avoid loading the entire file into memory
 * @param params Upload parameters
 * @param params.filePath The path to the file on disk
 * @param params.fileName Optional filename to use (defaults to the name from filePath)
 * @param params.apiKey Mistral API key
 * @param params.baseURL Mistral API base URL
 * @returns The response from Mistral API
 */
export async function uploadDocumentToMistral({
  apiKey,
  filePath,
  baseURL = DEFAULT_MISTRAL_BASE_URL,
  fileName = '',
  allowedAddresses,
  uploadResponseMaxBytes = MAX_MISTRAL_UPLOAD_RESPONSE_BYTES,
  signal,
  timeout = DEFAULT_OUTBOUND_TIMEOUTS_MS.ocrMs,
}: {
  apiKey: string;
  filePath: string;
  baseURL?: string;
  fileName?: string;
  allowedAddresses?: string[] | null;
  uploadResponseMaxBytes?: number;
  signal?: AbortSignal;
  timeout?: number;
}): Promise<MistralFileUploadResponse> {
  const form = new FormData();
  form.append('purpose', 'ocr');
  const actualFileName = fileName || path.basename(filePath);

  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs', signal),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...form.getHeaders(),
    },
    maxBodyLength: Infinity,
    maxContentLength: uploadResponseMaxBytes,
  };

  configureMistralTransport(config, `${baseURL}/files`, allowedAddresses);

  const fileStream = fs.createReadStream(filePath);
  form.append('file', fileStream, { filename: actualFileName });

  try {
    const response = await axios.post(`${baseURL}/files`, form, config);
    return response.data;
  } finally {
    fileStream.destroy();
  }
}

export async function getSignedUrl({
  apiKey,
  fileId,
  expiry = 24,
  baseURL = DEFAULT_MISTRAL_BASE_URL,
  allowedAddresses,
  signal,
  timeout = DEFAULT_OUTBOUND_TIMEOUTS_MS.ocrMs,
}: {
  apiKey: string;
  fileId: string;
  expiry?: number;
  baseURL?: string;
  allowedAddresses?: string[] | null;
  signal?: AbortSignal;
  timeout?: number;
  contentProtected?: boolean;
}): Promise<MistralSignedUrlResponse> {
  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs', signal),
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  };

  const signedUrlTarget = `${baseURL}/files/${fileId}/url?expiry=${expiry}`;
  configureMistralTransport(config, signedUrlTarget, allowedAddresses);

  return axios
    .get(`${baseURL}/files/${fileId}/url?expiry=${expiry}`, config)
    .then((res) => res.data)
    .catch((error) => {
      throw createOCRError(error, 'Error fetching signed URL.');
    });
}

/**
 * @param {Object} params
 * @param {string} params.apiKey
 * @param {string} params.url - The document or image URL
 * @param {string} [params.documentType='document_url'] - 'document_url' or 'image_url'
 * @param {string} [params.model]
 * @param {string} [params.baseURL]
 * @returns {Promise<OCRResult>}
 */
export async function performOCR({
  url,
  apiKey,
  model = DEFAULT_MISTRAL_MODEL,
  baseURL = DEFAULT_MISTRAL_BASE_URL,
  documentType = 'document_url',
  allowedAddresses,
  signal,
  timeout = DEFAULT_OUTBOUND_TIMEOUTS_MS.ocrMs,
}: {
  url: string;
  apiKey: string;
  model?: string;
  baseURL?: string;
  documentType?: 'document_url' | 'image_url';
  allowedAddresses?: string[] | null;
  signal?: AbortSignal;
  timeout?: number;
  contentProtected?: boolean;
}): Promise<OCRResult> {
  const documentKey = documentType === 'image_url' ? 'image_url' : 'document_url';

  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs', signal),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
  };

  const ocrURL = baseURL.endsWith('/ocr') ? baseURL : `${baseURL}/ocr`;
  configureMistralTransport(config, ocrURL, allowedAddresses);

  return axios
    .post(
      ocrURL,
      {
        model,
        image_limit: 0,
        include_image_base64: false,
        document: {
          type: documentType,
          [documentKey]: url,
        },
      },
      config,
    )
    .then((res) => res.data)
    .catch((error) => {
      throw createOCRError(error, 'Error performing OCR.');
    });
}

/**
 * Deletes a file from Mistral API
 * @param params Delete parameters
 * @param params.fileId The file ID to delete
 * @param params.apiKey Mistral API key
 * @param params.baseURL Mistral API base URL
 * @returns Promise that resolves when the file is deleted
 */
export async function deleteMistralFile({
  fileId,
  apiKey,
  baseURL = DEFAULT_MISTRAL_BASE_URL,
  allowedAddresses,
  timeout = DEFAULT_OUTBOUND_TIMEOUTS_MS.ocrMs,
  contentProtected = false,
}: {
  fileId: string;
  apiKey: string;
  baseURL?: string;
  allowedAddresses?: string[] | null;
  timeout?: number;
  contentProtected?: boolean;
}): Promise<void> {
  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs'),
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  };

  configureMistralTransport(config, `${baseURL}/files/${fileId}`, allowedAddresses);

  try {
    const result = await axios.delete(`${baseURL}/files/${fileId}`, config);
    if (contentProtected) {
      logger.debug(`Mistral file ${fileId} deleted successfully`);
    } else {
      logger.debug(`Mistral file ${fileId} deleted successfully:`, result.data);
    }
  } catch (error) {
    logOCRError(`Error deleting Mistral file ${fileId}.`, error);
  }
}

/**
 * Determines if a value needs to be loaded from environment
 */
function needsEnvLoad(value: string): boolean {
  return envVarRegex.test(value) || !value.trim();
}

/**
 * Gets the environment variable name for a config value
 */
function getEnvVarName(configValue: string, defaultName: string): string {
  if (!envVarRegex.test(configValue)) {
    return defaultName;
  }
  return extractVariableName(configValue) || defaultName;
}

/** The variable that names OCR's default destination, the one `OCR_API_KEY` belongs with. */
const DEFAULT_OCR_BASEURL_VAR = 'OCR_BASEURL';

/** Whether a base URL is OCR's default destination: unset, or `${OCR_BASEURL}`. */
function isDefaultOCRDestination(baseURL: string): boolean {
  const trimmed = baseURL.trim();
  return trimmed === '' || extractVariableName(trimmed) === DEFAULT_OCR_BASEURL_VAR;
}

/**
 * Resolves a configuration value from either hardcoded or environment
 */
async function resolveConfigValue(
  configValue: string,
  defaultEnvName: string,
  authValues: OCRAuthResult['values'],
  defaultValue?: string,
): Promise<string> {
  // If it's a hardcoded value (not env var and not empty), use it directly
  if (!needsEnvLoad(configValue)) {
    return configValue;
  }

  // Otherwise, get from auth values
  const envVarName = getEnvVarName(configValue, defaultEnvName);
  return authValues[envVarName]?.value || defaultValue || '';
}

/** Rejects while the merge leaves the OCR settings unavailable (`~/app/destinations`). */
function assertOCRAvailable(context: OCRContext): void {
  if (context.req.config?.ocr?.baseURL === REFUSED_ADDRESS) {
    throw new Error('OCR is not available. An administrator needs to review its settings.');
  }
}

/**
 * Loads authentication configuration from OCR config.
 *
 * An empty API key falls back to the deployment's `OCR_API_KEY` only while the base URL is the
 * deployment's default OCR destination too: unset, or `${OCR_BASEURL}`. With any other base URL,
 * a literal or a reference to another variable, an empty key stays empty: the deployment's key is
 * never sent to a host a config override chose, including when the override's inherited key was
 * dropped for pointing OCR elsewhere.
 */
async function loadAuthConfig(context: OCRContext): Promise<AuthConfig> {
  const appConfig = context.req.config;
  const ocrConfig = appConfig?.ocr;
  const rawApiKeyConfig = ocrConfig?.apiKey || '';
  const apiKeyConfig = isEncryptedSecretPayload(rawApiKeyConfig)
    ? (decryptConfigSecret(rawApiKeyConfig) ?? '')
    : rawApiKeyConfig;
  const baseURLConfig = ocrConfig?.baseURL || '';
  const baseURLFromEnv = needsEnvLoad(baseURLConfig);
  const apiKeyBlank = !apiKeyConfig.trim();
  const defaultDestination = isDefaultOCRDestination(baseURLConfig);
  const apiKeyFromEnv = envVarRegex.test(apiKeyConfig) || (apiKeyBlank && defaultDestination);
  const literalApiKey = apiKeyBlank ? '' : apiKeyConfig;

  if (apiKeyBlank && !defaultDestination) {
    logger.warn(
      '[loadAuthConfig] OCR has a configured base URL and no API key; the default OCR_API_KEY is only used with the default OCR base URL',
    );
  }

  if (!apiKeyFromEnv && !baseURLFromEnv) {
    return {
      apiKey: literalApiKey,
      baseURL: baseURLConfig,
    };
  }

  const authFields: string[] = [];

  if (baseURLFromEnv) {
    authFields.push(getEnvVarName(baseURLConfig, DEFAULT_OCR_BASEURL_VAR));
  }

  if (apiKeyFromEnv) {
    authFields.push(getEnvVarName(apiKeyConfig, 'OCR_API_KEY'));
  }

  const { values: authValues, trustedBaseURL } = await context.loadOCRAuthValues({
    userId: context.req.user?.id || '',
    authFields,
    optional: new Set([DEFAULT_OCR_BASEURL_VAR]),
  });

  const apiKey = apiKeyFromEnv
    ? await resolveConfigValue(apiKeyConfig, 'OCR_API_KEY', authValues)
    : literalApiKey;
  const baseURL = await resolveConfigValue(
    baseURLConfig,
    DEFAULT_OCR_BASEURL_VAR,
    authValues,
    DEFAULT_MISTRAL_BASE_URL,
  );

  const keyField = apiKeyFromEnv ? getEnvVarName(apiKeyConfig, 'OCR_API_KEY') : undefined;
  const urlField = baseURLFromEnv
    ? getEnvVarName(baseURLConfig, DEFAULT_OCR_BASEURL_VAR)
    : undefined;
  const userURL = urlField != null && authValues[urlField]?.source === 'user';
  const userKey = keyField != null && authValues[keyField]?.source === 'user';
  if (userURL && apiKey && !userKey) {
    return { apiKey, baseURL: trustedBaseURL || DEFAULT_MISTRAL_BASE_URL };
  }

  return { apiKey, baseURL };
}

/**
 * Gets the model configuration
 */
function getModelConfig(ocrConfig?: TCustomConfig['ocr']): string {
  const modelConfig = ocrConfig?.mistralModel || '';

  if (!modelConfig.trim()) {
    return DEFAULT_MISTRAL_MODEL;
  }

  if (envVarRegex.test(modelConfig)) {
    return extractEnvVariable(modelConfig) || DEFAULT_MISTRAL_MODEL;
  }

  return modelConfig.trim();
}

/**
 * Gets the region configuration for Vertex AI
 */
function getRegionConfig(ocrConfig?: TCustomConfig['ocr']): string | undefined {
  const regionConfig = ocrConfig?.region || '';

  if (!regionConfig.trim()) {
    return undefined;
  }

  if (envVarRegex.test(regionConfig)) {
    return extractEnvVariable(regionConfig) || undefined;
  }

  return regionConfig.trim();
}

/**
 * Determines document type based on file
 */
function getDocumentType(file: Express.Multer.File): 'image_url' | 'document_url' {
  const mimetype = (file.mimetype || '').toLowerCase();
  const originalname = file.originalname || '';
  const isImage =
    mimetype.startsWith('image') || /\.(png|jpe?g|gif|bmp|webp|tiff?)$/i.test(originalname);

  return isImage ? 'image_url' : 'document_url';
}

/**
 * Processes OCR result pages into aggregated text and images
 */
function processOCRResult(ocrResult: OCRResult): { text: string; images: string[] } {
  let aggregatedText = '';
  const images: string[] = [];
  let hasReadableText = false;

  ocrResult.pages.forEach((page: OCRResultPage, index: number) => {
    const markdown = typeof page?.markdown === 'string' ? page.markdown : '';
    if (hasUsableExtractedText(markdown)) {
      hasReadableText = true;
    }
    if (ocrResult.pages.length > 1) {
      aggregatedText += `# PAGE ${index + 1}\n`;
    }

    aggregatedText += markdown + '\n\n';

    if (!page.images || page.images.length === 0) {
      return;
    }

    page.images.forEach((image: OCRImage) => {
      if (image.image_base64) {
        images.push(image.image_base64);
      }
    });
  });

  if (!hasReadableText) {
    throw new EmptyExtractedTextError('OCR service returned no readable text');
  }

  return { text: aggregatedText, images };
}

/**
 * Logs an OCR failure with status, error code, and short reason, and returns an Error.
 */
function createOCRError(error: unknown, baseMessage: string): Error {
  const { metadata, timeoutMessage, disconnected } = logOCRError(baseMessage, error);
  return new OCRProviderError(baseMessage, metadata, { timeoutMessage, disconnected });
}

/**
 * Uploads a file to the Mistral OCR API and processes the OCR result.
 *
 * @param params - The params object.
 * @param params.req - The request object from Express. It should have a `user` property with an `id`
 *                       representing the user
 * @param params.file - The file object, which is part of the request. The file object should
 *                                     have a `mimetype` property that tells us the file type
 * @param params.loadAuthValues - Function to load authentication values
 * @returns - The result object containing the processed `text` and `images` (not currently used),
 *                       along with the `filename` and `bytes` properties.
 */
export const uploadMistralOCR = async (context: OCRContext): Promise<MistralOCRUploadResult> => {
  assertOCRAvailable(context);
  let mistralFileId: string | undefined;
  let apiKey: string | undefined;
  let baseURL: string | undefined;
  const contentProtected = hasActiveFilePolicy(context.req.config?.filters);

  const allowedAddresses = context.req.config?.ocr?.allowedAddresses;
  const timeout = getOutboundTimeoutMs(context.req.config, 'ocrMs');

  try {
    const authConfig = await loadAuthConfig(context);
    apiKey = authConfig.apiKey;
    baseURL = authConfig.baseURL;
    const model = getModelConfig(context.req.config?.ocr);

    const mistralFile = await uploadDocumentToMistral({
      signal: context.signal,
      filePath: context.file.path,
      fileName: context.file.originalname,
      uploadResponseMaxBytes: context.req.config?.ocr?.uploadResponseMaxBytes,
      apiKey,
      baseURL,
      allowedAddresses,
      timeout,
    });

    mistralFileId = mistralFile.id;

    const signedUrlResponse = await getSignedUrl({
      signal: context.signal,
      apiKey,
      baseURL,
      fileId: mistralFile.id,
      allowedAddresses,
      timeout,
    });

    const documentType = getDocumentType(context.file);
    const ocrResult = await performOCR({
      signal: context.signal,
      url: signedUrlResponse.url,
      documentType,
      baseURL,
      apiKey,
      model,
      allowedAddresses,
      timeout,
    });

    if (!ocrResult || !ocrResult.pages || ocrResult.pages.length === 0) {
      throw new OCRProviderError(
        'No OCR result returned from service, may be down or the file is not supported.',
        { type: 'Error', code: 'EMPTY_OCR_RESULT', reason: 'No OCR pages returned' },
      );
    }
    const { text, images } = processOCRResult(ocrResult);

    if (mistralFileId && apiKey && baseURL) {
      await deleteMistralFile({
        fileId: mistralFileId,
        apiKey,
        baseURL,
        allowedAddresses,
        timeout,
        contentProtected,
      });
    }

    return {
      filename: context.file.originalname,
      bytes: text.length * 4,
      filepath: FileSources.mistral_ocr,
      text,
      images,
    };
  } catch (error) {
    if (mistralFileId && apiKey && baseURL) {
      await deleteMistralFile({
        fileId: mistralFileId,
        apiKey,
        baseURL,
        allowedAddresses,
        timeout,
        contentProtected,
      });
    }
    if (error instanceof EmptyExtractedTextError) {
      throw error;
    }
    throw createOCRError(error, 'Error uploading document to Mistral OCR API:');
  }
};

/**
 * Use Azure Mistral OCR API to processe the OCR result.
 *
 * @param params - The params object.
 * @param params.req - The request object from Express. It should have a `user` property with an `id`
 *                       representing the user
 * @param params.appConfig - Application configuration object
 * @param params.file - The file object, which is part of the request. The file object should
 *                                     have a `mimetype` property that tells us the file type
 * @param params.loadAuthValues - Function to load authentication values
 * @returns - The result object containing the processed `text` and `images` (not currently used),
 *                       along with the `filename` and `bytes` properties.
 */
export const uploadAzureMistralOCR = async (
  context: OCRContext,
): Promise<MistralOCRUploadResult> => {
  assertOCRAvailable(context);
  try {
    const { apiKey, baseURL } = await loadAuthConfig(context);
    const model = getModelConfig(context.req.config?.ocr);
    const allowedAddresses = context.req.config?.ocr?.allowedAddresses;
    const timeout = getOutboundTimeoutMs(context.req.config, 'ocrMs');

    const { content: buffer } = await readFileAsBuffer(context.file.path, {
      fileSize: context.file.size,
    });
    const base64 = buffer.toString('base64');
    /** Uses actual mimetype of the file, 'image/jpeg' as fallback since it seems to be accepted regardless of mismatch */
    const base64Prefix = `data:${context.file.mimetype || 'image/jpeg'};base64,`;

    const documentType = getDocumentType(context.file);
    const ocrResult = await performOCR({
      signal: context.signal,
      apiKey,
      baseURL,
      model,
      url: `${base64Prefix}${base64}`,
      documentType,
      allowedAddresses,
      timeout,
    });

    if (!ocrResult || !ocrResult.pages || ocrResult.pages.length === 0) {
      throw new OCRProviderError(
        'No OCR result returned from service, may be down or the file is not supported.',
        { type: 'Error', code: 'EMPTY_OCR_RESULT', reason: 'No OCR pages returned' },
      );
    }

    const { text, images } = processOCRResult(ocrResult);

    return {
      filename: context.file.originalname,
      bytes: text.length * 4,
      filepath: FileSources.azure_mistral_ocr,
      text,
      images,
    };
  } catch (error) {
    if (error instanceof EmptyExtractedTextError) {
      throw error;
    }
    throw createOCRError(error, 'Error uploading document to Azure Mistral OCR API:');
  }
};

/**
 * Loads Google service account configuration
 */
async function loadGoogleAuthConfig(
  timeout: number,
  signal?: AbortSignal,
): Promise<{
  serviceAccount: GoogleServiceAccount;
  accessToken: string;
}> {
  /** Path from environment variable or default location */
  const serviceKeyPath =
    process.env.GOOGLE_SERVICE_KEY_FILE ||
    path.join(__dirname, '..', '..', '..', 'api', 'data', 'auth.json');

  const serviceKey = await loadServiceKey(serviceKeyPath);

  if (!serviceKey) {
    throw new OCRProviderError(
      `Google service account not found or could not be loaded from ${serviceKeyPath}`,
      { type: 'Error', code: 'GOOGLE_AUTH_MISSING', reason: 'Service account not found' },
    );
  }

  if (!serviceKey.client_email || !serviceKey.private_key || !serviceKey.project_id) {
    throw new OCRProviderError('Invalid Google service account configuration', {
      type: 'Error',
      code: 'GOOGLE_AUTH_INVALID',
      reason: 'Invalid service account configuration',
    });
  }

  const jwt = await createJWT(serviceKey as GoogleServiceAccount);
  const accessToken = await exchangeJWTForAccessToken(jwt, timeout, signal);

  return {
    serviceAccount: serviceKey as GoogleServiceAccount,
    accessToken,
  };
}

/**
 * Creates a JWT token manually
 */
async function createJWT(serviceKey: GoogleServiceAccount): Promise<string> {
  const crypto = await import('crypto');

  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceKey.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');

  const signatureInput = `${encodedHeader}.${encodedPayload}`;

  const sign = crypto.createSign('RSA-SHA256');
  sign.update(signatureInput);
  sign.end();

  const signature = sign.sign(serviceKey.private_key!, 'base64url');

  return `${signatureInput}.${signature}`;
}

/**
 * Exchanges JWT for access token
 */
async function exchangeJWTForAccessToken(
  jwt: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs', signal),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  };

  applyAxiosProxyConfig(config, 'https://oauth2.googleapis.com/token');

  const response = await axios.post(
    'https://oauth2.googleapis.com/token',
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
    config,
  );

  if (!response.data?.access_token) {
    throw new OCRProviderError('No access token in response', {
      type: 'Error',
      code: 'GOOGLE_TOKEN_MISSING',
      reason: 'No access token in response',
    });
  }

  return response.data.access_token;
}

/**
 * Performs OCR using Google Vertex AI
 */
async function performGoogleVertexOCR({
  url,
  accessToken,
  projectId,
  model,
  region,
  documentType = 'document_url',
  signal,
  timeout = DEFAULT_OUTBOUND_TIMEOUTS_MS.ocrMs,
}: {
  url: string;
  accessToken: string;
  projectId: string;
  model: string;
  region?: string;
  documentType?: 'document_url' | 'image_url';
  signal?: AbortSignal;
  timeout?: number;
}): Promise<OCRResult> {
  // Priority: function parameter > MISTRAL_VERTEX_REGION > GOOGLE_LOC > default
  const location = region || process.env.MISTRAL_VERTEX_REGION || process.env.GOOGLE_LOC || 'us-central1';
  const modelId = model || 'mistral-ocr-2505';

  let baseURL: string;
  if (location === 'global') {
    baseURL = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/publishers/mistralai/models/${modelId}:rawPredict`;
  } else {
    baseURL = `https://${location}-aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/mistralai/models/${modelId}:rawPredict`;
  }

  const documentKey = documentType === 'image_url' ? 'image_url' : 'document_url';

  const requestBody = {
    model: modelId,
    document: {
      type: documentType,
      [documentKey]: url,
    },
    include_image_base64: true,
  };

  logger.debug('Sending request to Google Vertex AI:', {
    url: baseURL,
    body: {
      ...requestBody,
      document: { ...requestBody.document, [documentKey]: 'base64_data_hidden' },
    },
  });

  const config: AxiosRequestConfig = {
    ...outboundRequestBudget(timeout, 'ocrMs', signal),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  };

  applyAxiosProxyConfig(config, baseURL);

  return axios
    .post(baseURL, requestBody, config)
    .then((res) => {
      logger.debug('Google Vertex AI response received');
      return res.data;
    })
    .catch((error) => {
      throw createOCRError(error, 'Error calling Google Vertex AI Mistral OCR.');
    });
}

/**
 * Use Google Vertex AI Mistral OCR API to process the OCR result.
 *
 * @param params - The params object.
 * @param params.req - The request object from Express. It should have a `user` property with an `id`
 *                       representing the user
 * @param params.appConfig - Application configuration object
 * @param params.file - The file object, which is part of the request. The file object should
 *                                     have a `mimetype` property that tells us the file type
 * @param params.loadAuthValues - Function to load authentication values
 * @returns - The result object containing the processed `text` and `images` (not currently used),
 *                       along with the `filename` and `bytes` properties.
 */
export const uploadGoogleVertexMistralOCR = async (
  context: OCRContext,
): Promise<MistralOCRUploadResult> => {
  assertOCRAvailable(context);
  try {
    const timeout = getOutboundTimeoutMs(context.req.config, 'ocrMs');
    const { serviceAccount, accessToken } = await loadGoogleAuthConfig(timeout, context.signal);
    const model = getModelConfig(context.req.config?.ocr);
    const region = getRegionConfig(context.req.config?.ocr);

    const { content: buffer } = await readFileAsBuffer(context.file.path, {
      fileSize: context.file.size,
    });
    const base64 = buffer.toString('base64');
    const base64Prefix = `data:${context.file.mimetype || 'application/pdf'};base64,`;

    const documentType = getDocumentType(context.file);
    const ocrResult = await performGoogleVertexOCR({
      signal: context.signal,
      url: `${base64Prefix}${base64}`,
      accessToken,
      projectId: serviceAccount.project_id!,
      model,
      region,
      documentType,
      timeout,
    });

    if (!ocrResult || !ocrResult.pages || ocrResult.pages.length === 0) {
      throw new OCRProviderError(
        'No OCR result returned from service, may be down or the file is not supported.',
        { type: 'Error', code: 'EMPTY_OCR_RESULT', reason: 'No OCR pages returned' },
      );
    }

    const { text, images } = processOCRResult(ocrResult);

    return {
      filename: context.file.originalname,
      bytes: text.length * 4,
      filepath: FileSources.vertexai_mistral_ocr as string,
      text,
      images,
    };
  } catch (error) {
    if (error instanceof EmptyExtractedTextError) {
      throw error;
    }
    throw createOCRError(error, 'Error uploading document to Google Vertex AI Mistral OCR:');
  }
};
