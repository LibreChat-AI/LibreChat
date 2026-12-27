import { ListingErrorCodes } from 'librechat-data-provider';
import type {
  ListingKind,
  ListingState,
  ListingCapability,
  ListingReportReason,
} from 'librechat-data-provider';
import type { Section } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';

/** The label of each report reason, spelled out so the unused-key check can see every key. */
export const REASON_LABELS: Record<ListingReportReason, TranslationKeys> = {
  malicious: 'com_marketplace_reason_malicious',
  secrets: 'com_marketplace_reason_secrets',
  impersonation: 'com_marketplace_reason_impersonation',
  broken: 'com_marketplace_reason_broken',
  inappropriate: 'com_marketplace_reason_inappropriate',
  other: 'com_marketplace_reason_other_issue',
};

/** The label of each state a listing is shown in besides published. */
export const STATES: Partial<Record<ListingState, TranslationKeys>> = {
  pending: 'com_marketplace_state_pending',
  rejected: 'com_marketplace_state_rejected',
  unlisted: 'com_marketplace_state_unlisted',
  removed: 'com_marketplace_state_removed',
  draft: 'com_marketplace_state_draft',
};

/** Where a listing page was opened from, so Back returns to the same search. */
export type Origin = { from?: string };

export const KINDS: Record<
  ListingKind,
  {
    section: Section;
    one: TranslationKeys;
    many: TranslationKeys;
    /** Said where the role may not create the kind, so it cannot install or update one. */
    denied: TranslationKeys;
  }
> = {
  agent: {
    section: 'agents',
    one: 'com_marketplace_kind_agent',
    many: 'com_marketplace_kind_agents',
    denied: 'com_marketplace_no_create_agent',
  },
  mcpServer: {
    section: 'mcp',
    one: 'com_marketplace_kind_mcp',
    many: 'com_marketplace_kind_mcps',
    denied: 'com_marketplace_no_create_mcp',
  },
  skill: {
    section: 'skills',
    one: 'com_marketplace_kind_skill',
    many: 'com_marketplace_kind_skills',
    denied: 'com_marketplace_no_create_skill',
  },
  prompt: {
    section: 'prompts',
    one: 'com_marketplace_kind_prompt',
    many: 'com_marketplace_kind_prompts',
    denied: 'com_marketplace_no_create_prompt',
  },
};

const ERRORS: Record<string, TranslationKeys> = {
  [ListingErrorCodes.NOT_FOUND]: 'com_marketplace_error_not_found',
  [ListingErrorCodes.FORBIDDEN]: 'com_marketplace_error_forbidden',
  [ListingErrorCodes.NOT_PUBLISHED]: 'com_marketplace_error_not_published',
  [ListingErrorCodes.DISABLED]: 'com_marketplace_error_disabled',
  [ListingErrorCodes.KIND_DISABLED]: 'com_marketplace_error_disabled',
  [ListingErrorCodes.REMOVED]: 'com_marketplace_error_removed',
  [ListingErrorCodes.DEPENDENCY_MISSING]: 'com_marketplace_error_dependency',
  [ListingErrorCodes.NAME_CONFLICT]: 'com_marketplace_error_name_conflict',
  [ListingErrorCodes.INSTALL_CONFLICT]: 'com_marketplace_error_conflict',
  [ListingErrorCodes.VERSION_CHANGED]: 'com_marketplace_error_version_changed',
  [ListingErrorCodes.SERVER_UNAVAILABLE]: 'com_marketplace_error_server',
  [ListingErrorCodes.LIMIT_REACHED]: 'com_marketplace_error_limit',
};

/** The stable code a failed marketplace request carries, from a thrown error or an install row. */
export function errorCode(error: unknown): string | undefined {
  const body = error as { response?: { data?: { code?: unknown } }; code?: unknown } | undefined;
  const code = body?.response?.data?.code ?? body?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The localized message key for a failure code; unknown codes get the generic one. */
export function errorKey(code?: string): TranslationKeys {
  return (code && ERRORS[code]) || 'com_marketplace_error_generic';
}

export type CapabilityRow = {
  id: string;
  group: 'hosts' | 'tools' | 'behavior' | 'credentials';
  key: TranslationKeys;
  value?: string;
};

/**
 * Turns an approved version's capability strings into rows the UI groups. The OAuth host stays
 * in the same group as the server host so a reader sees every place the listing connects to.
 */
export function describeCapabilities(capabilities: ListingCapability[] = []): CapabilityRow[] {
  return capabilities.map((capability): CapabilityRow => {
    const [name, ...rest] = capability.split(':');
    const value = rest.join(':') || undefined;
    switch (name) {
      case 'network':
        return { id: capability, group: 'hosts', key: 'com_marketplace_cap_network', value };
      case 'oauth':
        return { id: capability, group: 'hosts', key: 'com_marketplace_cap_oauth', value };
      case 'oauthMismatch':
        return { id: capability, group: 'hosts', key: 'com_marketplace_cap_oauth_mismatch', value };
      case 'tools':
      case 'allowedTools':
        return { id: capability, group: 'tools', key: 'com_marketplace_cap_tool', value };
      case 'actions':
        return { id: capability, group: 'tools', key: 'com_marketplace_cap_action', value };
      case 'skills':
        return { id: capability, group: 'tools', key: 'com_marketplace_cap_skill' };
      case 'servers':
        return { id: capability, group: 'tools', key: 'com_marketplace_cap_server' };
      case 'needsCredentials':
        return { id: capability, group: 'credentials', key: 'com_marketplace_cap_credentials' };
      case 'alwaysApply':
        return { id: capability, group: 'behavior', key: 'com_marketplace_cap_always_apply' };
      case 'executableFiles':
        return { id: capability, group: 'behavior', key: 'com_marketplace_cap_executable' };
      case 'modelInvocation':
        return { id: capability, group: 'behavior', key: 'com_marketplace_cap_model' };
      default:
        return { id: capability, group: 'behavior', key: 'com_marketplace_cap_instructions' };
    }
  });
}

export type Dependency = {
  listingId: string;
  minVersion: number;
  name?: string;
  /** Present once the server reports it; a kind that does not yet leaves it out. */
  status?: 'installed' | 'installable' | 'unavailable';
  /** A skill the install switches on for the user. */
  activates?: boolean;
  /** What the dependency's version may do. */
  capabilities?: ListingCapability[];
};

/** `requires` as the version carries it, reading the optional name and status when present. */
export function readDependencies(requires: Array<Record<string, unknown>> = []): Dependency[] {
  return requires.map((item) => ({
    listingId: String(item.listingId),
    minVersion: Number(item.minVersion) || 1,
    name: typeof item.name === 'string' ? item.name : undefined,
    status:
      item.status === 'installed' || item.status === 'installable' || item.status === 'unavailable'
        ? item.status
        : undefined,
  }));
}

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
export const formatCount = (value: number) => compact.format(value);
