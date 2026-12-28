import { AuthTypeEnum } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ActionPolicyConfig, ActionRefusal } from '~/actions/save';
import { actionOriginWithPort } from '~/actions/domains';
import { refuseSavedOrigin } from '~/actions/save';
import { isActionDomainAllowed } from '~/auth';

type ActionOAuthEndpointField = 'authorization_url' | 'client_url';

interface ActionOAuthAuthMetadata {
  type?: AuthTypeEnum | string | null;
  authorization_url?: string | null;
  client_url?: string | null;
}

const NOT_ALLOWED = 'endpoint URL is not allowed.';

class ActionOAuthError extends Error {
  constructor(
    fieldName: ActionOAuthEndpointField,
    message: string,
    readonly code?: ActionRefusal['code'],
  ) {
    super(`Invalid action OAuth ${fieldName}: ${message}`);
    this.name = 'ActionOAuthError';
  }
}

function invalidActionOAuth(
  fieldName: ActionOAuthEndpointField,
  message: string,
  code?: ActionRefusal['code'],
): never {
  throw new ActionOAuthError(fieldName, message, code);
}

/**
 * Holds an action OAuth endpoint to the same destination policy as the action's API host:
 * `actions.allowedDomains` when it is set, and the private-address block with its
 * `actions.allowedAddresses` exemptions either way.
 */
export async function validateActionOAuthEndpoint(
  url: string | null | undefined,
  fieldName: ActionOAuthEndpointField,
  allowedAddresses?: string[] | null,
  allowedDomains?: string[] | null,
): Promise<void> {
  const origin = parseOAuthOrigin(url, fieldName);
  if (!(await isActionDomainAllowed(origin, allowedDomains, allowedAddresses))) {
    invalidActionOAuth(fieldName, NOT_ALLOWED);
  }
}

/** The endpoint's origin with its port spelled out, as for the action's API host. */
function parseOAuthOrigin(
  url: string | null | undefined,
  fieldName: ActionOAuthEndpointField,
): string | undefined {
  if (!url || typeof url !== 'string') {
    invalidActionOAuth(fieldName, 'endpoint URL is required.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    invalidActionOAuth(fieldName, 'unable to parse endpoint URL.');
  }

  if (parsedUrl.protocol !== 'https:') {
    invalidActionOAuth(fieldName, 'only HTTPS endpoint URLs are permitted.');
  }

  return actionOriginWithPort(url);
}

/** The check of a save: both OAuth endpoints follow the rule of the action's own server. */
export async function validateSavedActionOAuth(
  auth: ActionOAuthAuthMetadata | null | undefined,
  config: ActionPolicyConfig | undefined,
): Promise<void> {
  if (!auth || auth.type !== AuthTypeEnum.OAuth) return;
  for (const fieldName of ['authorization_url', 'client_url'] as const) {
    const refusal = await refuseSavedOrigin(parseOAuthOrigin(auth[fieldName], fieldName), config);
    if (!refusal) continue;
    const blocked = refusal.code === 'ACTION_ADDRESS_NOT_ALLOWED';
    invalidActionOAuth(fieldName, blocked ? refusal.message : NOT_ALLOWED, refusal.code);
  }
}

/** Answers a save whose OAuth endpoints cannot be used; false means the response was sent. */
export async function checkActionOAuthForRequest(
  auth: ActionOAuthAuthMetadata | null | undefined,
  config: ActionPolicyConfig | undefined,
  res: Response,
): Promise<boolean> {
  try {
    await validateSavedActionOAuth(auth, config);
    return true;
  } catch (error) {
    if (!(error instanceof ActionOAuthError)) throw error;
    res.status(400).json({ code: error.code, message: error.message });
    return false;
  }
}

export async function validateActionOAuthMetadata(
  auth?: ActionOAuthAuthMetadata | null,
  allowedAddresses?: string[] | null,
  allowedDomains?: string[] | null,
): Promise<void> {
  if (!auth || auth.type !== AuthTypeEnum.OAuth) {
    return;
  }

  await validateActionOAuthEndpoint(
    auth.authorization_url,
    'authorization_url',
    allowedAddresses,
    allowedDomains,
  );
  await validateActionOAuthEndpoint(
    auth.client_url,
    'client_url',
    allowedAddresses,
    allowedDomains,
  );
}
