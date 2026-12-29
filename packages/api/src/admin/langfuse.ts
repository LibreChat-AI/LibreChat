import { z } from 'zod';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';
import {
  logger,
  getConfigRevision,
  BASE_CONFIG_PRINCIPAL_ID,
  isConfigRevisionConflict,
} from '@librechat/data-schemas';
import type {
  TCustomConfig,
  TLangfuseConnectionStatus,
  TUpdateLangfuseConnectionRequest,
  TLangfuseConnectionTestErrorCode,
  TLangfuseConnectionTestRequest,
  TLangfuseConnectionTestResponse,
  TLangfuseSessionLinkResponse,
  TLangfuseUnavailableResponse,
  TUpdateLangfusePromptSyncRequest,
  TLangfusePromptListResponse,
  TLangfusePromptGetResponse,
  TLangfusePromptSyncResult,
  TLangfusePromptErrorBody,
} from 'librechat-data-provider';
import type { ConfigRevision, ConfigRecord, MessageMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { LangfusePromptConnection, LangfuseTextPromptSelector } from '~/langfuse/prompts';
import type { LangfuseTenantDestination } from '~/langfuse/tenantDestinations';
import type { LangfusePromptSyncRunner } from '~/langfuse/promptSyncRunner';
import type { StoredBaseConfig } from '~/langfuse/promptSync';
import type { ServerRequest } from '~/types/http';
import type { ImageConfigDeps } from './config';
import type { RecordAuditEntry } from './audit';
import {
  isLangfuseConnectionAvailable,
  isLangfusePromptSyncAvailable,
  getLangfusePromptSyncTimeoutMs,
  getLangfuseConnectionAvailability,
  getLangfusePromptSyncLockLeaseMs,
  getLangfusePromptSyncMaxPages,
} from '~/langfuse/policy';
import {
  readStoredLangfuse,
  buildPromptSyncConnection,
  toLangfusePromptErrorResponse,
  getPromptSyncSourceIdentity,
} from '~/langfuse/promptSync';
import {
  getLangfuseTenantDestinations,
  resolveLangfuseTenantDestination,
} from '~/langfuse/tenantDestinations';
import {
  listLangfusePrompts,
  getLangfuseTextPrompt,
  LangfusePromptRequestError,
} from '~/langfuse/prompts';
import { redirectPolicyFor, resolveLangfuseHeaders } from '~/langfuse/utils';
import { decryptConfigSecret, encryptConfigSecretFields } from './secrets';
import { ConfigValidationError, withImageValidation } from './config';
import { scopeHeadersToDestination } from '~/langfuse/destinations';
import { trackLangfuseTransition } from '~/langfuse/tracking';
import { resolveLangfuseSession } from '~/langfuse/session';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createAdminAuditEmitter } from './audit';
import { mergeHeaders } from '~/utils/headers';

const ENCRYPTED_PREFIX = 'v3:';
const LANGFUSE_VERIFICATION_TIMEOUT_MS = 10_000;

type LangfuseConnectionChange =
  | 'created'
  | 'credentials_rotated'
  | 'destination_changed'
  | 'disabled'
  | 'enabled'
  | 'updated';
type LangfuseConnectionChanges = [LangfuseConnectionChange, ...LangfuseConnectionChange[]];

export interface LangfuseConnectionEvent {
  event_name: 'librechat.langfuse.connection.changed';
  tenant_id?: string;
  configured: boolean;
  enabled: boolean;
  destination?: string;
  change: LangfuseConnectionChange;
  changes: LangfuseConnectionChange[];
  verification_result: 'skipped' | 'success' | 'failed';
}

/** Stored base-config fields the Langfuse admin handlers read. The data-schemas `ConfigRecord` satisfies it. */
export interface LangfuseAdminConfig extends StoredBaseConfig {
  priority?: number;
  isActive?: boolean;
  updatedAt?: Date;
}

export interface AdminLangfuseDeps extends ImageConfigDeps {
  /**
   * Sets the fields in one compare-and-swap write, re-reading on a concurrent change. An
   * omitted priority keeps the stored one (Base merges first whatever its priority).
   */
  patchConfigFields: (
    principalType: PrincipalType,
    principalId: string,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority?: number,
  ) => Promise<ConfigRecord | null>;
  toggleConfigActive: (
    principalType: PrincipalType,
    principalId: string,
    isActive: boolean,
    session?: undefined,
    options?: { expectedRevision: ConfigRevision },
  ) => Promise<ConfigRecord | null>;
  getMessages: MessageMethods['getMessages'];
  syncPromptCatalog: LangfusePromptSyncRunner;
  invalidateConfigCaches?: (tenantId?: string) => Promise<void>;
  recordConnectionUpdate?: (event: LangfuseConnectionEvent) => void;
  /** Optional audit emission for connection and prompt sync updates; fail-open unless `auditFailClosed`. */
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
}

function getTenantId(req: ServerRequest): string | undefined {
  return (req.user as { tenantId?: string } | undefined)?.tenantId;
}

function buildStatus(config: LangfuseAdminConfig | null): TLangfuseConnectionStatus {
  const stored = readStoredLangfuse(config);
  const configured = Boolean(stored?.publicKey && stored?.secretKey);
  const promptSyncAvailable = isLangfusePromptSyncAvailable();
  return {
    connectionAvailable: isLangfuseConnectionAvailable(),
    configured,
    enabled: configured && stored?.enabled === true,
    destinations: getLangfuseTenantDestinations(),
    destination: stored?.destination,
    publicKey: stored?.publicKey,
    secretKeyPreview: stored?.secretKeyPreview,
    updatedAt: config?.updatedAt ? new Date(config.updatedAt).toISOString() : undefined,
    promptSync: {
      available: promptSyncAvailable,
      enabled: promptSyncAvailable && stored?.promptSync?.enabled === true,
    },
  };
}

function getConnectionChanges(
  stored: TCustomConfig['langfuse'],
  enabled: boolean,
  destination: string,
  publicKey: string,
  secretKey: string,
): LangfuseConnectionChanges {
  if (!stored?.publicKey || !stored.secretKey) {
    return ['created'];
  }
  const changes: LangfuseConnectionChange[] = [];
  if (stored.destination !== destination) {
    changes.push('destination_changed');
  }
  if (stored.publicKey !== publicKey || secretKey !== '') {
    changes.push('credentials_rotated');
  }
  if (stored.enabled !== true && enabled) {
    changes.push('enabled');
  }
  if (stored.enabled === true && !enabled) {
    changes.push('disabled');
  }
  const [change, ...additionalChanges] = changes;
  return change ? [change, ...additionalChanges] : ['updated'];
}

/**
 * 404 on a deployment that offers no Langfuse connection, with the reason (`tracing_disabled`,
 * `env_credentials`, `fanout_disabled`, `tenant_export_disabled`): every route here is behind the
 * Langfuse capability, so only its holders learn why.
 */
function rejectWhenConnectionUnavailable(res: Response): Response | undefined {
  const availability = getLangfuseConnectionAvailability();
  if (availability.available) {
    return undefined;
  }
  const body: TLangfuseUnavailableResponse = {
    error: 'Langfuse connection settings are not available',
    code: 'LANGFUSE_UNAVAILABLE',
    reason: availability.reason,
  };
  return res.status(404).json(body);
}

const promptSyncUpdateSchema: z.ZodType<TUpdateLangfusePromptSyncRequest> = z
  .object({ enabled: z.boolean() })
  .strict();

const trimmedPromptString = (maxLength: number) => z.string().trim().min(1).max(maxLength);

const promptListQuerySchema = z.object({
  name: trimmedPromptString(256).optional(),
  label: trimmedPromptString(256).optional(),
  tag: trimmedPromptString(256).optional(),
  page: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  fromUpdatedAt: z.string().datetime().optional(),
  toUpdatedAt: z.string().datetime().optional(),
});

const promptNameParamSchema = trimmedPromptString(256);

const promptVersionQuerySchema = z.coerce
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .optional();

/** Maps a thrown Langfuse prompt request failure to the stable `{ code }`
 *  contract. Never forwards the upstream body, headers or credentials; logs
 *  only the error's own code/status/message, which `prompts.ts` guarantees
 *  are free of secrets. */
function respondToPromptRequestError(res: Response, error: unknown, logPrefix: string): Response {
  if (error instanceof LangfusePromptRequestError) {
    logger.error(logPrefix, error);
    const { status, body } = toLangfusePromptErrorResponse(error);
    return res.status(status).json(body);
  }

  logger.error(logPrefix, error);
  return res.status(500).json({ code: 'internal' } satisfies TLangfusePromptErrorBody);
}

type LangfuseVerificationFailure = {
  errorCode: TLangfuseConnectionTestErrorCode;
  message: string;
};

function getLangfuseTestFailure(status: number): LangfuseVerificationFailure {
  if (status === 401) {
    return {
      errorCode: 'invalid_credentials',
      message: 'Langfuse rejected these keys. Check the destination and keys',
    };
  }

  if (status === 403) {
    return {
      errorCode: 'access_denied',
      message: 'Langfuse denied access. Check the API key type and project status.',
    };
  }

  if (status === 429) {
    return {
      errorCode: 'rate_limited',
      message: 'Langfuse is rate limiting verification. Try again later.',
    };
  }

  if (status >= 500) {
    return {
      errorCode: 'server_error',
      message: 'Langfuse is returning server errors. This may be a Langfuse incident.',
    };
  }

  return {
    errorCode: 'unexpected_response',
    message: `Langfuse responded with status ${status}`,
  };
}

type LangfuseVerificationResult =
  | { success: true; projectId: string }
  | {
      success: false;
      errorCode: TLangfuseConnectionTestErrorCode;
      message: string;
      responseStatus?: number;
    };

async function verifyLangfuseCredentials(
  destination: LangfuseTenantDestination,
  publicKey: string,
  secretKey: string,
  headers?: Record<string, string>,
): Promise<LangfuseVerificationResult> {
  try {
    const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');
    const signal = AbortSignal.timeout(LANGFUSE_VERIFICATION_TIMEOUT_MS);
    const response = await fetch(`${destination.baseUrl}/api/public/projects`, {
      headers: mergeHeaders(headers, { Authorization: `Basic ${auth}` }),
      signal,
      ...redirectPolicyFor(headers),
    });
    if (!response.ok) {
      return {
        success: false,
        ...getLangfuseTestFailure(response.status),
        responseStatus: response.status >= 500 ? 502 : 400,
      };
    }
    let projects: unknown;
    try {
      projects = await response.json();
    } catch {
      return {
        success: false,
        errorCode: 'unexpected_response',
        message: 'Langfuse returned an invalid project response',
        responseStatus: 400,
      };
    }
    const projectId =
      projects != null &&
      typeof projects === 'object' &&
      Array.isArray((projects as { data?: unknown }).data) &&
      (projects as { data: unknown[] }).data.length === 1 &&
      typeof (projects as { data: Array<{ id?: unknown }> }).data[0]?.id === 'string'
        ? (projects as { data: Array<{ id: string }> }).data[0].id.trim()
        : '';
    if (!projectId) {
      return {
        success: false,
        errorCode: 'unexpected_response',
        message: 'Langfuse did not return a project identity',
        responseStatus: 400,
      };
    }

    return { success: true, projectId };
  } catch (error) {
    logger.error('[adminLangfuse] connection verification error:', error);
    if (error instanceof Error && error.name === 'TimeoutError') {
      return {
        success: false,
        errorCode: 'timeout',
        message: 'Langfuse verification timed out',
        responseStatus: 502,
      };
    }
    return {
      success: false,
      errorCode: 'unreachable',
      message: 'Could not reach the Langfuse host',
      responseStatus: 502,
    };
  }
}

/**
 * Admin handlers for the per-tenant Langfuse connection.
 *
 * The connection is stored as a `langfuse` override on the base config so it is
 * resolved for every user in the tenant. The secret key is encrypted at rest and
 * never returned by read endpoints; reads expose only non-secret metadata.
 */
export function createAdminLangfuseHandlers(deps: AdminLangfuseDeps): {
  getConnection: (req: ServerRequest, res: Response) => Promise<Response>;
  getSessionLink: (req: ServerRequest, res: Response) => Promise<Response>;
  updateConnection: (req: ServerRequest, res: Response) => Promise<Response>;
  testConnection: (req: ServerRequest, res: Response) => Promise<Response>;
  updatePromptSync: (req: ServerRequest, res: Response) => Promise<Response>;
  listPrompts: (req: ServerRequest, res: Response) => Promise<Response>;
  getPrompt: (req: ServerRequest, res: Response) => Promise<Response>;
  syncPrompts: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    findConfigByPrincipal,
    patchConfigFields,
    toggleConfigActive,
    getMessages,
    syncPromptCatalog,
    invalidateConfigCaches,
    recordConnectionUpdate = (event) =>
      logger.info({ message: '[adminLangfuse] Connection updated', ...event }),
    recordAuditEntry,
    auditFailClosed,
  } = deps;
  const emitAudit = createAdminAuditEmitter({
    recordAuditEntry,
    failClosed: auditFailClosed,
    logPrefix: '[adminLangfuse]',
  });

  function findBaseConfig(options?: {
    includeInactive?: boolean;
  }): Promise<LangfuseAdminConfig | null> {
    return options
      ? findConfigByPrincipal(PrincipalType.ROLE, BASE_CONFIG_PRINCIPAL_ID, options)
      : findConfigByPrincipal(PrincipalType.ROLE, BASE_CONFIG_PRINCIPAL_ID);
  }

  /** Shared 404 gate for the prompt-sync routes. `updatePromptSync` only
   *  needs the env-availability check: it is itself the write path for the
   *  stored switch, so it has nothing stored to compare against. */
  function rejectWhenPromptSyncUnavailable(res: Response): Response | undefined {
    if (!isLangfusePromptSyncAvailable()) {
      return res.status(404).json({ error: 'Langfuse prompt sync is not available' });
    }
    return undefined;
  }

  /** Tenant-switch gate for the list/get prompt routes. Reads the stored base
   *  config once — the same source `buildStatus` reads — and hands that one
   *  document back to the caller so it can also become the connection's
   *  tenant-owned fields (destination, keys, `promptSync`) instead of the
   *  cached `req.config`: a rotated destination or key can then never be
   *  paired with a stale credential from another instance's config cache.
   *  Checking `promptSync.enabled` off this same read also keeps this gate
   *  from disagreeing with the toggle's own status response through the
   *  config cache's TTL or across instances. */
  async function gatePromptSyncTenantSwitch(
    res: Response,
  ): Promise<
    | { response: Response; stored?: undefined }
    | { response?: undefined; stored: TCustomConfig['langfuse'] }
  > {
    const disabledResponse = rejectWhenPromptSyncUnavailable(res);
    if (disabledResponse) {
      return { response: disabledResponse };
    }

    const stored = readStoredLangfuse(await findBaseConfig());
    if (stored?.promptSync?.enabled !== true) {
      return {
        response: res.status(404).json({ error: 'Langfuse prompt sync is not available' }),
      };
    }

    return { stored };
  }

  /** Prompt reads use the same stored document for their switch and credentials.
   * Only proxy headers come from the deployment config. */
  function resolvePromptSyncConnection(
    req: ServerRequest,
    stored: TCustomConfig['langfuse'],
  ): LangfusePromptConnection | null {
    return buildPromptSyncConnection(req.config, stored, getTenantId(req));
  }

  async function getConnection(req: ServerRequest, res: Response): Promise<Response> {
    if (!isLangfusePromptSyncAvailable()) {
      const disabledResponse = rejectWhenConnectionUnavailable(res);
      if (disabledResponse) {
        return disabledResponse;
      }
    }

    try {
      const config = await findBaseConfig();
      return res.status(200).json(buildStatus(config));
    } catch (error) {
      logger.error('[adminLangfuse] getConnection error:', error);
      return res.status(500).json({ error: 'Failed to read Langfuse connection' });
    }
  }

  async function getSessionLink(req: ServerRequest, res: Response): Promise<Response> {
    const disabledResponse = rejectWhenConnectionUnavailable(res);
    if (disabledResponse) {
      return disabledResponse;
    }

    const conversationId = (req.params as { conversationId?: string }).conversationId?.trim();
    const userId = req.user?.id ?? req.user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!conversationId) {
      return res.status(400).json({ error: 'conversationId is required' });
    }

    try {
      const session = await resolveLangfuseSession({
        config: readStoredLangfuse(await findBaseConfig()),
        conversationId,
        userId,
        getMessages,
      });
      const response: TLangfuseSessionLinkResponse = session
        ? { url: session.url, destinationId: session.destinationId }
        : { url: null };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[adminLangfuse] getSessionLink error:', error);
      return res.status(500).json({ error: 'Failed to resolve Langfuse session' });
    }
  }

  async function updateConnection(req: ServerRequest, res: Response): Promise<Response> {
    const disabledResponse = rejectWhenConnectionUnavailable(res);
    if (disabledResponse) {
      return disabledResponse;
    }

    try {
      const body = (req.body ?? {}) as TUpdateLangfuseConnectionRequest;
      const enabled = body.enabled === true;
      const destination = typeof body.destination === 'string' ? body.destination.trim() : '';
      const publicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
      const secretKey = typeof body.secretKey === 'string' ? body.secretKey.trim() : '';

      if (!destination) {
        return res.status(400).json({ error: 'destination is required' });
      }
      if (!publicKey) {
        return res.status(400).json({ error: 'publicKey is required' });
      }
      if (secretKey.startsWith(ENCRYPTED_PREFIX)) {
        return res.status(400).json({ error: 'Encrypted secretKey values cannot be submitted' });
      }

      const existing = await findBaseConfig({ includeInactive: true });
      const stored = readStoredLangfuse(existing);
      const hasStoredSecret = Boolean(stored?.secretKey);
      const tenantDestination = resolveLangfuseTenantDestination(destination);
      const isPureDisableOfStoredConnection =
        !enabled &&
        secretKey === '' &&
        hasStoredSecret &&
        stored?.destination === destination &&
        stored.publicKey === publicKey;

      if (!tenantDestination && !isPureDisableOfStoredConnection) {
        return res.status(400).json({ error: 'destination is not configured' });
      }
      if (!secretKey && !hasStoredSecret) {
        return res
          .status(400)
          .json({ error: 'secretKey is required for first-time configuration' });
      }

      const persistedDestination = tenantDestination?.key ?? destination;
      const connectionChanged =
        secretKey !== '' ||
        stored?.destination !== persistedDestination ||
        stored?.publicKey !== publicKey;
      let verifiedProjectId = stored?.projectId;
      if (connectionChanged) {
        if (!tenantDestination) {
          return res.status(400).json({ error: 'destination is not configured' });
        }
        if (!secretKey) {
          return res
            .status(400)
            .json({ error: 'secretKey is required when changing the destination or publicKey' });
        }
        const verification = await verifyLangfuseCredentials(
          tenantDestination,
          publicKey,
          secretKey,
          scopeHeadersToDestination(
            resolveLangfuseHeaders(req.config?.langfuse?.headers),
            tenantDestination.baseUrl,
          ),
        );
        if (!verification.success) {
          return res
            .status(verification.responseStatus ?? 400)
            .json({ error: verification.message });
        }
        verifiedProjectId = verification.projectId;
      }

      /** A toggle writes the switch alone: the connection it read may have been replaced
       * since, and writing those fields back would pair them with the newer secret. */
      const fields: Record<string, unknown> = { 'langfuse.enabled': enabled };
      if (connectionChanged) {
        fields['langfuse.destination'] = persistedDestination;
        fields['langfuse.publicKey'] = publicKey;
        fields['langfuse.projectId'] = verifiedProjectId;
        fields['langfuse.secretKey'] = secretKey;
      }

      let updated = await patchConfigFields(
        PrincipalType.ROLE,
        BASE_CONFIG_PRINCIPAL_ID,
        PrincipalModel.ROLE,
        encryptConfigSecretFields(fields),
      );
      /** The patch has committed by now, so a failed activation must not skip the cache
       * invalidation or the audit entry; it is rethrown once both have started. */
      let activationError: unknown;
      if (updated?.isActive === false) {
        try {
          const base = updated;
          const activated = await withImageValidation(
            deps,
            base,
            { ...base, isActive: true },
            base,
            () =>
              toggleConfigActive(PrincipalType.ROLE, BASE_CONFIG_PRINCIPAL_ID, true, undefined, {
                expectedRevision: getConfigRevision(base),
              }),
          );
          if (activated) {
            updated = activated;
          } else {
            /** A null result means the config vanished meanwhile (a concurrent delete). */
            activationError = new Error('Langfuse base config no longer exists');
          }
        } catch (error) {
          activationError = error;
        }
      }

      /** Recorded before the audit and the activation error, since the patch has committed.
       * Reactivating Base also restores its stored prompt-sync switch. */
      if (updated) {
        trackLangfuseTransition(req, existing, updated, isLangfusePromptSyncAvailable());
      }
      const status = buildStatus(updated ?? existing);
      const changes = getConnectionChanges(
        stored,
        enabled,
        persistedDestination,
        publicKey,
        secretKey,
      );
      let verificationResult: LangfuseConnectionEvent['verification_result'] = 'skipped';
      if (activationError) {
        verificationResult = 'failed';
      } else if (connectionChanged) {
        verificationResult = 'success';
      }
      recordConnectionUpdate({
        event_name: 'librechat.langfuse.connection.changed',
        tenant_id: getTenantId(req),
        configured: status.configured,
        enabled: activationError ? false : status.enabled,
        destination: status.destination,
        change: changes[0],
        changes,
        verification_result: verificationResult,
      });
      /** Settled before responding, so the caller's next read sees the update. */
      try {
        await invalidateConfigCaches?.(getTenantId(req));
      } catch (err) {
        logger.error(
          '[adminLangfuse] Cache invalidation failed after update:',
          getSafeErrorMetadata(err),
        );
      }

      /** Recorded after the cache invalidation so audit latency never delays it. Records which parts changed, never the keys themselves. */
      await emitAudit(req, {
        action: 'langfuse.updated',
        severity: 'warning',
        target: { type: 'langfuse', id: 'connection' },
        metadata: {
          changes: [...changes].sort().join(','),
          enabled: activationError ? false : status.enabled,
          ...(activationError ? { activation: 'failed' } : {}),
          ...(status.destination ? { destination: status.destination } : {}),
        },
      });

      if (activationError instanceof ConfigValidationError) {
        return res
          .status(400)
          .json({ code: 'CONFIG_OVERRIDE_INVALID', issues: activationError.issues });
      }
      if (activationError) {
        throw activationError;
      }
      return res.status(200).json(status);
    } catch (error) {
      if (isConfigRevisionConflict(error)) {
        return res.status(409).json({
          error: 'Config was modified by another request',
          code: 'CONFIG_VERSION_CONFLICT',
        });
      }
      logger.error('[adminLangfuse] updateConnection error:', error);
      return res.status(500).json({ error: 'Failed to update Langfuse connection' });
    }
  }

  async function testConnection(req: ServerRequest, res: Response): Promise<Response> {
    const disabledResponse = rejectWhenConnectionUnavailable(res);
    if (disabledResponse) {
      return disabledResponse;
    }

    try {
      const body = (req.body ?? {}) as TLangfuseConnectionTestRequest;
      const destination = typeof body.destination === 'string' ? body.destination.trim() : '';
      const publicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
      let secretKey = typeof body.secretKey === 'string' ? body.secretKey.trim() : '';
      const tenantDestination = resolveLangfuseTenantDestination(destination);

      if (!destination || !publicKey) {
        return res.status(400).json({ error: 'destination and publicKey are required' });
      }
      if (!tenantDestination) {
        return res.status(400).json({ error: 'destination is not configured' });
      }
      if (secretKey.startsWith(ENCRYPTED_PREFIX)) {
        return res.status(400).json({ error: 'Encrypted secretKey values cannot be submitted' });
      }

      if (!secretKey) {
        const existing = await findBaseConfig();
        const stored = readStoredLangfuse(existing);
        const unchangedConnection =
          stored?.destination === tenantDestination.key && stored.publicKey === publicKey;
        if (unchangedConnection && stored.secretKey) {
          secretKey = decryptConfigSecret(stored.secretKey) ?? '';
          if (!secretKey) {
            const failed: TLangfuseConnectionTestResponse = {
              success: false,
              errorCode: 'stored_secret_unavailable',
            };
            return res.status(200).json(failed);
          }
        }
      }

      if (!secretKey) {
        const failed: TLangfuseConnectionTestResponse = {
          success: false,
          errorCode: 'missing_secret',
        };
        return res.status(200).json(failed);
      }

      const result = await verifyLangfuseCredentials(
        tenantDestination,
        publicKey,
        secretKey,
        scopeHeadersToDestination(
          resolveLangfuseHeaders(req.config?.langfuse?.headers),
          tenantDestination.baseUrl,
        ),
      );
      const response: TLangfuseConnectionTestResponse = result.success
        ? { success: true }
        : { success: false, errorCode: result.errorCode };
      return res.status(200).json(response);
    } catch (error) {
      logger.error('[adminLangfuse] testConnection error:', error);
      const result: TLangfuseConnectionTestResponse = {
        success: false,
        errorCode: 'unreachable',
      };
      return res.status(200).json(result);
    }
  }

  async function updatePromptSync(req: ServerRequest, res: Response): Promise<Response> {
    const disabledResponse = rejectWhenPromptSyncUnavailable(res);
    if (disabledResponse) {
      return disabledResponse;
    }

    const parsedBody = promptSyncUpdateSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({ code: 'invalid_request' } satisfies TLangfusePromptErrorBody);
    }

    try {
      /** Read only to compare product facts. A failed read records no fact. */
      const previous = req.productTracking?.enabled
        ? await findBaseConfig({ includeInactive: true }).catch(() => undefined)
        : undefined;
      // Omitting priority preserves the stored value. The patch also keeps
      // an inactive base config inactive.
      const updated = await patchConfigFields(
        PrincipalType.ROLE,
        BASE_CONFIG_PRINCIPAL_ID,
        PrincipalModel.ROLE,
        { 'langfuse.promptSync.enabled': parsedBody.data.enabled },
      );
      /** Recorded before the audit, which can fail closed after the patch has committed. */
      if (updated && previous !== undefined) {
        trackLangfuseTransition(req, previous, updated, isLangfusePromptSyncAvailable());
      }

      invalidateConfigCaches?.(getTenantId(req))?.catch((err) =>
        logger.error('[adminLangfuse] Cache invalidation failed after prompt sync update:', err),
      );

      await emitAudit(req, {
        action: 'langfuse.updated',
        severity: 'warning',
        target: { type: 'langfuse', id: 'prompt-sync' },
        metadata: { enabled: parsedBody.data.enabled },
      });

      // An inactive config is invisible to `getConnection` (which reads
      // without `includeInactive`), so report the same empty status here.
      return res.status(200).json(buildStatus(updated?.isActive === false ? null : updated));
    } catch (error) {
      logger.error('[adminLangfuse] updatePromptSync error:', error);
      return res.status(500).json({ error: 'Failed to update Langfuse prompt sync setting' });
    }
  }

  async function listPrompts(req: ServerRequest, res: Response): Promise<Response> {
    const gate = await gatePromptSyncTenantSwitch(res);
    if (gate.response) {
      return gate.response;
    }

    const parsedQuery = promptListQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({ code: 'invalid_request' } satisfies TLangfusePromptErrorBody);
    }

    const connection = resolvePromptSyncConnection(req, gate.stored);
    if (!connection) {
      return res.status(409).json({ code: 'not_configured' } satisfies TLangfusePromptErrorBody);
    }

    try {
      const result = await listLangfusePrompts(connection, parsedQuery.data, {
        timeoutMs: getLangfusePromptSyncTimeoutMs(),
      });
      return res.status(200).json(result satisfies TLangfusePromptListResponse);
    } catch (error) {
      return respondToPromptRequestError(res, error, '[adminLangfuse] listPrompts error:');
    }
  }

  async function getPrompt(req: ServerRequest, res: Response): Promise<Response> {
    const gate = await gatePromptSyncTenantSwitch(res);
    if (gate.response) {
      return gate.response;
    }

    const parsedName = promptNameParamSchema.safeParse((req.params as { name?: string }).name);
    const parsedVersion = promptVersionQuerySchema.safeParse(
      (req.query as { version?: unknown }).version,
    );
    if (!parsedName.success || !parsedVersion.success) {
      return res.status(400).json({ code: 'invalid_request' } satisfies TLangfusePromptErrorBody);
    }

    const connection = resolvePromptSyncConnection(req, gate.stored);
    if (!connection) {
      return res.status(409).json({ code: 'not_configured' } satisfies TLangfusePromptErrorBody);
    }

    const selector: LangfuseTextPromptSelector =
      parsedVersion.data != null ? { version: parsedVersion.data } : { label: 'production' };

    try {
      const result = await getLangfuseTextPrompt(connection, parsedName.data, selector, {
        timeoutMs: getLangfusePromptSyncTimeoutMs(),
      });
      if (!result.ok) {
        const status = result.error.code === 'not_found' ? 404 : 422;
        return res
          .status(status)
          .json({ code: result.error.code } satisfies TLangfusePromptErrorBody);
      }
      return res.status(200).json(result.value satisfies TLangfusePromptGetResponse);
    } catch (error) {
      return respondToPromptRequestError(res, error, '[adminLangfuse] getPrompt error:');
    }
  }

  /** Syncs every Langfuse text prompt in the tenant's project into the local
   *  catalog as read-only pointer groups. Gated the same way as `listPrompts`/
   *  `getPrompt` (deployment, tenant switch, resolvable connection), plus the
   *  source identity the runner records on each new group. Runs under the
   *  per-tenant distributed lock the runner itself acquires; a lock already
   *  held or lost mid-run never reaches this handler as a thrown error, so
   *  those map to `409`/`503` instead of the generic catch-all.
   *
   *  The sync runs inside this HTTP request. The page cap (default 50 pages
   *  of 100 prompts each, 5,000 prompts) is the request-sized ceiling; a
   *  larger catalog is truncated at the cap with a warning log, not an
   *  error — the response's `complete: false` tells the caller the run
   *  stopped before every upstream page was read. The lock lease (default
   *  300 s) is renewed after every page but the last, and only between
   *  pages, so a page whose own processing outlasts the lease can still let
   *  a second run start concurrently. The sync is append-only: it creates
   *  pointers for new Langfuse text prompts and never deletes, re-grants or
   *  reconciles existing groups, so a prompt deleted in Langfuse keeps its
   *  local pointer; a truncated run is not resumed from where it stopped —
   *  a later run re-lists from page 1. */
  async function syncPrompts(req: ServerRequest, res: Response): Promise<Response> {
    const gate = await gatePromptSyncTenantSwitch(res);
    if (gate.response) {
      return gate.response;
    }

    const connection = resolvePromptSyncConnection(req, gate.stored);
    if (!connection) {
      return res.status(409).json({ code: 'not_configured' } satisfies TLangfusePromptErrorBody);
    }

    const timeoutMs = getLangfusePromptSyncTimeoutMs();
    try {
      const identity = await getPromptSyncSourceIdentity(
        req.config,
        gate.stored,
        getTenantId(req),
        timeoutMs,
      );
      if (!identity) {
        return res.status(409).json({ code: 'not_configured' } satisfies TLangfusePromptErrorBody);
      }

      const result = await syncPromptCatalog({
        source: {
          destination: identity.destination,
          projectId: identity.projectId,
          tenantId: getTenantId(req),
        },
        listPrompts: (query) => listLangfusePrompts(connection, query, { timeoutMs }),
        lockLeaseMs: getLangfusePromptSyncLockLeaseMs(req.config),
        maxPages: getLangfusePromptSyncMaxPages(req.config),
      });

      if (!result.ok) {
        const status = result.error.code === 'already_running' ? 409 : 503;
        return res
          .status(status)
          .json({ code: result.error.code } satisfies TLangfusePromptErrorBody);
      }

      return res.status(200).json(result.value satisfies TLangfusePromptSyncResult);
    } catch (error) {
      return respondToPromptRequestError(res, error, '[adminLangfuse] syncPrompts error:');
    }
  }

  return {
    getConnection,
    getSessionLink,
    updateConnection,
    testConnection,
    updatePromptSync,
    listPrompts,
    getPrompt,
    syncPrompts,
  };
}
