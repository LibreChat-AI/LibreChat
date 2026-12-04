import type { MCPOptions } from 'librechat-data-provider';

type ApiKeyConfig = Partial<NonNullable<MCPOptions['apiKey']>> | null | undefined;

const userApiKeyName = 'MCP_API_KEY(?:_[a-f0-9]{64})?';
const userApiKeyVariable = new RegExp(`^${userApiKeyName}$`);
const userApiKeyReference = new RegExp(`\\{\\{(${userApiKeyName})\\}\\}`);

/** Recognizes only server-generated API key fields, not similarly named explicit variables. */
export function isGeneratedUserApiKeyVariable(name: string): boolean {
  return userApiKeyVariable.test(name);
}

export function getUserApiKeyReference(value: string): string | undefined {
  return userApiKeyReference.exec(value)?.[1];
}

/** Removes a whole header when any generated reference is outside the allowed binding. */
export function filterUserApiKeyHeaders(
  headers: Record<string, string>,
  allowed?: { name: string; value: string },
): Record<string, string> {
  let filtered: Record<string, string> | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (
      userApiKeyReference.test(value) &&
      !(name.toLowerCase() === allowed?.name && value === allowed.value)
    ) {
      filtered ??= { ...headers };
      delete filtered[name];
    }
  }
  return filtered ?? headers;
}

export function getApiKeyHeaderName(apiKey: ApiKeyConfig): string {
  return apiKey?.authorization_type === 'custom'
    ? apiKey.custom_header || 'X-Api-Key'
    : 'Authorization';
}

/** The header injected by an operator-provided API key, before placeholder resolution. */
export function getAdminApiKeyHeader(
  apiKey: ApiKeyConfig,
): { name: string; value: string } | undefined {
  if (apiKey?.source !== 'admin' || !apiKey.key) {
    return;
  }
  const { key, authorization_type } = apiKey;
  const name = getApiKeyHeaderName(apiKey);
  const prefixes = { basic: 'Basic ', bearer: 'Bearer ', custom: '' };
  const prefix = prefixes[authorization_type ?? 'custom'];
  return { name, value: `${prefix}${key}` };
}

/** A shadowed catalog credential must not be injected or required by a chat connection. */
export function isApiKeyHeaderOverridden(
  apiKey: ApiKeyConfig,
  requestHeaders?: Record<string, string | undefined>,
): boolean {
  const injected = apiKey?.source === 'user' || getAdminApiKeyHeader(apiKey) != null;
  return (
    injected &&
    requestHeaders != null &&
    Object.keys(requestHeaders).some(
      (name) => name.toLowerCase() === getApiKeyHeaderName(apiKey).toLowerCase(),
    )
  );
}
