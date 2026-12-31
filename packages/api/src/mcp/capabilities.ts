import type { TMCPAppsPolicy } from 'librechat-data-provider';

/** With `-asks`, the session also says that a person can answer questions of the server. */
export type MCPClientCapabilityProfile = 'standard' | 'apps' | 'standard-asks' | 'apps-asks';

export const STANDARD_MCP_CAPABILITY_PROFILE: MCPClientCapabilityProfile = 'standard';
export const MCP_APPS_CAPABILITY_PROFILE: MCPClientCapabilityProfile = 'apps';

export const MCP_CAPABILITY_PROFILES: readonly MCPClientCapabilityProfile[] = [
  STANDARD_MCP_CAPABILITY_PROFILE,
  MCP_APPS_CAPABILITY_PROFILE,
  'standard-asks',
  'apps-asks',
];

const isProfile = (value: unknown): value is MCPClientCapabilityProfile =>
  MCP_CAPABILITY_PROFILES.some((profile) => profile === value);

export const hasApps = (profile: MCPClientCapabilityProfile): boolean =>
  profile === MCP_APPS_CAPABILITY_PROFILE || profile === 'apps-asks';

/**
 * A server of an older revision hears once for a whole session whether somebody can answer it. So
 * the calls of runs that can wait have a session of their own, beside the one for all others.
 */
export const canAnswer = (profile: MCPClientCapabilityProfile): boolean =>
  profile === 'standard-asks' || profile === 'apps-asks';

export const withAnswers = (profile: MCPClientCapabilityProfile): MCPClientCapabilityProfile =>
  hasApps(profile) ? 'apps-asks' : 'standard-asks';

/** Resolves the immutable capabilities negotiated by one MCP client session. */
export function resolveMCPClientCapabilityProfile(
  mcpApps?: Pick<TMCPAppsPolicy, 'enabled'>,
): MCPClientCapabilityProfile {
  return mcpApps?.enabled === true ? MCP_APPS_CAPABILITY_PROFILE : STANDARD_MCP_CAPABILITY_PROFILE;
}

/** Keeps internal pool keys distinct without changing the server's logical identity. */
export function getMCPConnectionPoolKey(
  serverName: string,
  capabilityProfile: MCPClientCapabilityProfile,
): string {
  return JSON.stringify([serverName, capabilityProfile]);
}

/** Decodes the private, profile-aware connection-pool identity. */
export function parseMCPConnectionPoolKey(poolKey: string): {
  serverName: string;
  capabilityProfile: MCPClientCapabilityProfile;
} {
  const parsed = JSON.parse(poolKey) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    !isProfile(parsed[1])
  ) {
    throw new Error('Invalid MCP connection pool key');
  }
  return { serverName: parsed[0], capabilityProfile: parsed[1] };
}

/** Reads the person, server and profile of a key made by `getMCPUserConnectionPoolKey`. */
export function isMCPUserConnectionPoolKeyOf(key: string, userId: string): boolean {
  try {
    const parsed: unknown = JSON.parse(key);
    return (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === userId &&
      typeof parsed[1] === 'string' &&
      isProfile(parsed[2])
    );
  } catch {
    return false;
  }
}

/** Keeps per-user work distinct by logical server and immutable capability profile. */
export function getMCPUserConnectionPoolKey(
  userId: string,
  serverName: string,
  capabilityProfile: MCPClientCapabilityProfile,
): string {
  return JSON.stringify([userId, serverName, capabilityProfile]);
}
