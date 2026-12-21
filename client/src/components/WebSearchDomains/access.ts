/** TSPI roles that may see and change the web search sites (the Brain checks the same). */
export const WEB_DOMAIN_ROLES: ReadonlySet<string> = new Set(['clinician', 'reviewer']);

export const canManageWebDomains = (tspiRole: string | null | undefined): boolean =>
  tspiRole != null && WEB_DOMAIN_ROLES.has(tspiRole);
