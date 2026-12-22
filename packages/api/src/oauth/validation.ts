import { AuthTypeEnum } from 'librechat-data-provider';

import type { ActionPolicyConfig } from '~/actions/save';
import { DOMAIN_REFUSED, refuseSavedOrigin } from '~/actions/save';
import { actionOriginWithPort } from '~/actions/domains';
import { isActionDomainAllowed } from '~/auth';

type ActionOAuthEndpointField = 'authorization_url' | 'client_url';

interface ActionOAuthAuthMetadata {
  type?: AuthTypeEnum | string | null;
  authorization_url?: string | null;
  client_url?: string | null;
}

const NOT_ALLOWED = 'endpoint URL is not allowed.';

function invalidActionOAuth(fieldName: ActionOAuthEndpointField, message: string): never {
  throw new Error(`Invalid action OAuth ${fieldName}: ${message}`);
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
    if (refusal) invalidActionOAuth(fieldName, refusal === DOMAIN_REFUSED ? NOT_ALLOWED : refusal);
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
