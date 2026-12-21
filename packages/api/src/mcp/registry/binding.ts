import { createHash } from 'crypto';
import type { MCPOptions } from 'librechat-data-provider';
import { getApiKeyHeaderName, getUserApiKeyReference } from '~/mcp/headers';

/**
 * The parts of a server config that decide where its credentials are sent. Structural, so the
 * admin config tier can compare configs as librechat.yaml and overrides spell them, before the
 * schema fills defaults.
 */
export type CredentialBindingConfig = {
  type?: string;
  url?: string;
  proxy?: string;
  apiKey?: Partial<NonNullable<MCPOptions['apiKey']>>;
  oauth?: Partial<NonNullable<MCPOptions['oauth']>>;
};

function getUrl(config: CredentialBindingConfig): string | undefined {
  return 'url' in config ? config.url : undefined;
}

function getProxy(config: CredentialBindingConfig): string | undefined {
  return 'proxy' in config ? config.proxy : undefined;
}

function normalizeUrl(value?: string, stripFragment = false): string | undefined {
  if (!value) {
    return value;
  }

  try {
    const url = new URL(value);
    if (stripFragment) {
      url.hash = '';
    }
    return url.href;
  } catch {
    return value;
  }
}

function normalizeTransport(type?: string): string | undefined {
  return type === 'http' ? 'streamable-http' : type;
}

function normalizeCustomHeader(apiKey: CredentialBindingConfig['apiKey']): string | undefined {
  if (apiKey?.authorization_type !== 'custom') {
    return undefined;
  }
  return (apiKey.custom_header || 'X-Api-Key').toLowerCase();
}

/** A credential's binding fields, normalized, by name: two configs that send it alike match. */
export type CredentialBindingFields = Record<string, string | undefined>;

function diffBindingFields(
  existing: CredentialBindingFields,
  updated: CredentialBindingFields,
): string[] {
  return Object.keys(existing).filter((field) => existing[field] !== updated[field]);
}

/**
 * The request-boundary fields (`url`, `type`, `proxy`, `apiKey.authorization_type`,
 * `apiKey.custom_header`) of a config, normalized: where an `apiKey.key` would be sent.
 */
export function getApiKeyBindingFields(config: CredentialBindingConfig): CredentialBindingFields {
  return {
    url: normalizeUrl(getUrl(config), true),
    type: normalizeTransport(config.type),
    proxy: normalizeUrl(getProxy(config), true),
    'apiKey.authorization_type': config.apiKey?.authorization_type,
    'apiKey.custom_header': normalizeCustomHeader(config.apiKey),
  };
}

/**
 * The request-boundary fields (`url`, `type`, `proxy`, `apiKey.authorization_type`,
 * `apiKey.custom_header`) that differ between two configs: where an `apiKey.key` would be sent.
 */
export function diffApiKeyBinding(
  existingConfig: CredentialBindingConfig,
  updatedConfig: CredentialBindingConfig,
): string[] {
  return diffBindingFields(
    getApiKeyBindingFields(existingConfig),
    getApiKeyBindingFields(updatedConfig),
  );
}

/** Returns fields that would move an omitted, stored admin key to a new request boundary. */
export function getChangedApiKeyBindingFields(
  existingConfig: MCPOptions,
  updatedConfig: MCPOptions,
): string[] {
  const preservesStoredKey =
    existingConfig.apiKey?.source === 'admin' &&
    !!existingConfig.apiKey.key &&
    updatedConfig.apiKey?.source === 'admin' &&
    !updatedConfig.apiKey.key;

  if (!preservesStoredKey) {
    return [];
  }

  return diffApiKeyBinding(existingConfig, updatedConfig);
}

type OAuthOptions = NonNullable<MCPOptions['oauth']>;

function normalizeOAuthMethods(values?: readonly string[]): string | undefined {
  if (!values?.length) {
    return undefined;
  }
  return JSON.stringify([...new Set(values)].sort());
}

/**
 * Keeps the optional OAuth binding fields an update omits (`token_endpoint_auth_methods_supported`
 * and the revocation settings) at their stored values, so leaving them out reads as unchanged.
 */
export function preserveOmittedOAuthBindingFields<T extends Partial<OAuthOptions>>(
  existingOAuth: Partial<OAuthOptions>,
  updatedOAuth: T,
): T {
  return {
    ...updatedOAuth,
    ...(updatedOAuth.token_endpoint_auth_methods_supported === undefined &&
      existingOAuth.token_endpoint_auth_methods_supported !== undefined && {
        token_endpoint_auth_methods_supported: existingOAuth.token_endpoint_auth_methods_supported,
      }),
    ...(updatedOAuth.revocation_endpoint === undefined &&
      existingOAuth.revocation_endpoint !== undefined && {
        revocation_endpoint: existingOAuth.revocation_endpoint,
      }),
    ...(updatedOAuth.revocation_endpoint_auth_methods_supported === undefined &&
      existingOAuth.revocation_endpoint_auth_methods_supported !== undefined && {
        revocation_endpoint_auth_methods_supported:
          existingOAuth.revocation_endpoint_auth_methods_supported,
      }),
  };
}

/**
 * The fields of a config that bind an OAuth client secret to its authorization server and
 * client, and the access token exchanged for it to the server and proxy it is sent through,
 * normalized; `null` without an `oauth` block.
 */
export function getOAuthSecretBindingFields(
  config: CredentialBindingConfig,
): CredentialBindingFields | null {
  const oauth = config.oauth;
  if (!oauth) {
    return null;
  }
  return {
    url: normalizeUrl(getUrl(config)),
    proxy: normalizeUrl(getProxy(config), true),
    'oauth.authorization_url': normalizeUrl(oauth.authorization_url),
    'oauth.token_url': normalizeUrl(oauth.token_url),
    'oauth.client_id': oauth.client_id,
    'oauth.token_exchange_method': oauth.token_exchange_method,
    'oauth.token_endpoint_auth_methods_supported': normalizeOAuthMethods(
      oauth.token_endpoint_auth_methods_supported,
    ),
    'oauth.revocation_endpoint': normalizeUrl(oauth.revocation_endpoint),
    'oauth.revocation_endpoint_auth_methods_supported': normalizeOAuthMethods(
      oauth.revocation_endpoint_auth_methods_supported,
    ),
  };
}

/**
 * The OAuth binding fields ({@link getOAuthSecretBindingFields}) that differ between two
 * configs: changing any of them while keeping a stored secret would hand that secret, or the
 * token it obtains, to a different destination or client.
 */
export function getChangedOAuthSecretBindingFields(
  existingConfig: CredentialBindingConfig,
  updatedConfig: CredentialBindingConfig,
): string[] {
  const existing = getOAuthSecretBindingFields(existingConfig);
  const updated = getOAuthSecretBindingFields(updatedConfig);
  if (!existing || !updated) {
    return [];
  }
  return diffBindingFields(existing, updated);
}

function userApiKeyBinding(config: MCPOptions, stripFragment = true): string {
  const fields = getApiKeyBindingFields(config);
  if (!stripFragment) {
    fields.url = normalizeUrl(getUrl(config));
    fields.proxy = normalizeUrl(getProxy(config));
  }
  return JSON.stringify([
    fields,
    normalizeUrl(config.oauth?.authorization_url, stripFragment),
    normalizeUrl(config.oauth?.token_url, stripFragment),
    // redirect_uri is sent as data, not used as an outbound request URL.
    normalizeUrl(config.oauth?.redirect_uri),
    normalizeUrl(config.oauth?.revocation_endpoint, stripFragment),
    config.oauth?.client_id,
  ]);
}

export function hasSameUserApiKeyBinding(config: MCPOptions, resolved: MCPOptions): boolean {
  return userApiKeyBinding(config) === userApiKeyBinding(resolved);
}

function hashBinding(binding: string): string {
  return `MCP_API_KEY_${createHash('sha256').update(binding).digest('hex')}`;
}

export function userApiKeyHeader(
  config: MCPOptions,
  variable: string,
): { name: string; value: string } {
  const type = config.apiKey?.authorization_type;
  const prefixes = { basic: 'Basic ', bearer: 'Bearer ' };
  const prefix = type === 'basic' || type === 'bearer' ? prefixes[type] : '';
  return {
    name: getApiKeyHeaderName(config.apiKey).toLowerCase(),
    value: `${prefix}{{${variable}}}`,
  };
}

/** Accept only a declared key matching the server-generated authentication header. */
export function getBoundUserApiKeyVariable(
  config: MCPOptions,
  current?: string,
): string | undefined {
  if (
    config.apiKey?.source !== 'user' ||
    !config.customUserVars ||
    !('headers' in config) ||
    !config.headers
  ) {
    return;
  }
  const name = getApiKeyHeaderName(config.apiKey).toLowerCase();
  let value: string | undefined;
  for (const [key, header] of Object.entries(config.headers)) {
    if (key.toLowerCase() !== name) continue;
    if (value !== undefined) return;
    value = header;
  }
  if (value === undefined) return;
  const variable = getUserApiKeyReference(value);
  if (
    !variable ||
    !Object.prototype.hasOwnProperty.call(config.customUserVars, variable) ||
    value !== userApiKeyHeader(config, variable).value
  ) {
    return;
  }
  /** An unhashed legacy field still serves its own generated header, bound at request time to the
   *  stored destination; saving never retains it, so the next save moves it to a hashed field. */
  if (variable === 'MCP_API_KEY') return current ? undefined : variable;
  if (variable === (current ?? hashBinding(userApiKeyBinding(config)))) {
    return variable;
  }
  // Earlier bindings included fragments. Match that exact stored boundary, not an arbitrary hash.
  if (variable === hashBinding(userApiKeyBinding(config, false))) {
    return variable;
  }
}

/** Retains a verified stored field only for an equivalent request boundary. */
export function getUserApiKeyVariable(config: MCPOptions, existingConfig?: MCPOptions): string {
  const binding = userApiKeyBinding(config);
  const current = hashBinding(binding);
  if (existingConfig?.apiKey?.source === 'user' && binding === userApiKeyBinding(existingConfig)) {
    const variable = getBoundUserApiKeyVariable(existingConfig, current);
    // A fragment-sensitive hash cannot be verified after its original fragment is changed.
    if (
      variable === current ||
      (variable && variable === hashBinding(userApiKeyBinding(config, false)))
    ) {
      return variable;
    }
  }
  return current;
}
