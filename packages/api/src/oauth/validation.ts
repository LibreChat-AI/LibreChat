import { AuthTypeEnum } from 'librechat-data-provider';

import { actionOriginWithPort } from '~/actions/domains';
import { isActionDomainAllowed } from '~/auth';

type ActionOAuthEndpointField = 'authorization_url' | 'client_url';

interface ActionOAuthAuthMetadata {
  type?: AuthTypeEnum | string | null;
  authorization_url?: string | null;
  client_url?: string | null;
}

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

  /** The port is spelled out, as for the action's API host, so a rule naming 443 covers it. */
  const origin = actionOriginWithPort(url);
  if (!(await isActionDomainAllowed(origin, allowedDomains, allowedAddresses))) {
    invalidActionOAuth(fieldName, 'endpoint URL is not allowed.');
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
