import path from 'node:path';
import { AuthKeys, ErrorTypes } from 'librechat-data-provider';
import type { GoogleCredentials, GoogleConfigOptions } from '~/types';
import { toHeaderText } from '~/utils/env';

export function getVertexProjectId(env: NodeJS.ProcessEnv) {
  return (
    env.VERTEX_PROJECT_ID ?? env.GOOGLE_CLOUD_PROJECT ?? env.GCLOUD_PROJECT ?? env.GOOGLE_PROJECT_ID
  );
}

export function getGoogleKeyPath(env: NodeJS.ProcessEnv) {
  return env.GOOGLE_SERVICE_KEY_FILE || path.join(process.cwd(), 'api', 'data', 'auth.json');
}

export function hasServiceKeyCredentials(serviceKey: Record<string, unknown>): boolean {
  return Object.keys(serviceKey).length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Only service-account fields from a stored key may reach GoogleAuth. */
export function resolveUserGoogleCredentials(value: string | null): GoogleCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value ?? '');
  } catch {
    if (value && !value.trimStart().startsWith('{')) {
      return { [AuthKeys.GOOGLE_API_KEY]: value };
    }
    throw new Error(ErrorTypes.INVALID_USER_KEY);
  }
  if (!isRecord(parsed)) {
    throw new Error(ErrorTypes.INVALID_USER_KEY);
  }
  const key = parsed;
  const apiKey = key[AuthKeys.GOOGLE_API_KEY];
  const raw = key[AuthKeys.GOOGLE_SERVICE_KEY];
  if (typeof apiKey === 'string' && !raw) {
    return { [AuthKeys.GOOGLE_API_KEY]: apiKey };
  }
  let service: unknown = raw;
  if (typeof raw === 'string') {
    try {
      service = JSON.parse(raw);
    } catch {
      throw new Error(ErrorTypes.INVALID_USER_KEY);
    }
  }
  if (!isRecord(service)) {
    throw new Error(ErrorTypes.INVALID_USER_KEY);
  }
  const fields = service;
  if (fields.type != null && fields.type !== 'service_account') {
    throw new Error(ErrorTypes.INVALID_USER_KEY);
  }
  const allowed = ['project_id', 'private_key_id', 'private_key', 'client_email', 'client_id'];
  const safe: Record<string, string> = { type: 'service_account' };
  for (const field of allowed) {
    if (typeof fields[field] === 'string') {
      safe[field] = fields[field];
    }
  }
  return {
    [AuthKeys.GOOGLE_SERVICE_KEY]: safe,
    ...(typeof apiKey === 'string' && { [AuthKeys.GOOGLE_API_KEY]: apiKey }),
  };
}

export function resolveGoogleAuth(
  credentials: string | GoogleCredentials | undefined,
  options: Pick<GoogleConfigOptions, 'forceVertex' | 'projectId'> = {},
  acceptRawApiKey = false,
) {
  let creds: GoogleCredentials = {};
  if (acceptRawApiKey && typeof credentials === 'string') {
    creds[AuthKeys.GOOGLE_API_KEY] = credentials;
  } else if (typeof credentials === 'string') {
    try {
      creds = JSON.parse(credentials);
    } catch {
      throw new Error('Error parsing string credentials');
    }
  } else if (credentials && typeof credentials === 'object') {
    creds = credentials;
  }

  const serviceKeyRaw = creds[AuthKeys.GOOGLE_SERVICE_KEY] ?? {};
  const serviceKey =
    typeof serviceKeyRaw === 'string' ? JSON.parse(serviceKeyRaw) : (serviceKeyRaw ?? {});

  const raw = creds[AuthKeys.GOOGLE_API_KEY] ?? null;
  const apiKey = typeof raw === 'string' ? toHeaderText(raw) : raw;
  let projectId = null;
  if (options.forceVertex === true) {
    projectId = options.projectId ?? serviceKey?.project_id ?? null;
  } else if (!apiKey) {
    projectId = serviceKey?.project_id ?? null;
  }
  return { apiKey, serviceKey, projectId };
}
