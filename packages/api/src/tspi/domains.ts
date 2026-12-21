/**
 * The Web search domains page: the sites the TSPI web evidence search may return. The Brain owns
 * the list (`web_search_domains`, falling back to WEB_SEARCH_DOMAINS when no site is active) and
 * decides who may change it (doctors, knowledge reviewers, platform admins); this module checks the
 * input, calls the Brain as the signed-in user and returns the browser's shape.
 */
import type { TspiBrainWebDomain, TspiBrainWebDomains } from './brainClient';
import type { TspiTokenUser } from '../auth/tspiMcpToken';
import type { TspiActionDeps } from './actions';
import { TspiBrainError } from './brainClient';
import { brainFor } from './actions';

const MAX_DOMAIN = 300;
const MAX_LABEL = 200;

export interface TspiWebDomain {
  id: string;
  domain: string;
  label: string | null;
  active: boolean;
  rowVersion: number;
  updatedAt: string | null;
}

export interface TspiWebDomains {
  domains: TspiWebDomain[];
  effective: string[];
  source: 'database' | 'environment';
  environmentDefault: string[];
  webSearchEnabled: boolean;
  siteSearchEnabled: boolean;
}

export interface TspiWebDomainInput {
  domain?: unknown;
  label?: unknown;
  active?: unknown;
}

const invalid = (message: string): TspiBrainError =>
  new TspiBrainError('invalid', 400, message, 'invalid_domain');

function toDomain(d: TspiBrainWebDomain): TspiWebDomain {
  return {
    id: d.id,
    domain: d.domain,
    label: d.label ?? null,
    active: d.active === true,
    rowVersion: d.row_version ?? 1,
    updatedAt: d.updated_at ?? null,
  };
}

function toDomains(b: TspiBrainWebDomains): TspiWebDomains {
  return {
    domains: (b.domains ?? []).map(toDomain),
    effective: b.effective ?? [],
    source: b.source === 'database' ? 'database' : 'environment',
    environmentDefault: b.environment_default ?? [],
    webSearchEnabled: b.web_search_enabled === true,
    siteSearchEnabled: b.site_search_enabled === true,
  };
}

function domainOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_DOMAIN) {
    throw invalid('Enter a website domain');
  }
  return value.trim();
}

function labelOf(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_LABEL) {
    throw invalid('Invalid label');
  }
  return value.trim();
}

const brain = (user: TspiTokenUser, deps: TspiActionDeps) =>
  brainFor(user, undefined, deps, { optionalConversation: true });

export async function listTspiWebDomains(
  user: TspiTokenUser,
  deps: TspiActionDeps,
): Promise<TspiWebDomains> {
  return toDomains(await (await brain(user, deps)).listWebDomains());
}

export async function addTspiWebDomain(
  user: TspiTokenUser,
  input: TspiWebDomainInput,
  deps: TspiActionDeps,
): Promise<TspiWebDomain> {
  const domain = domainOf(input.domain);
  const label = labelOf(input.label) || undefined;
  return toDomain(await (await brain(user, deps)).addWebDomain(domain, label));
}

export async function updateTspiWebDomain(
  user: TspiTokenUser,
  input: TspiWebDomainInput,
  deps: TspiActionDeps,
): Promise<TspiWebDomain> {
  const domain = domainOf(input.domain);
  const label = labelOf(input.label);
  if (input.active !== undefined && typeof input.active !== 'boolean') {
    throw invalid('Invalid change');
  }
  if (input.active === undefined && label === undefined) {
    throw invalid('Nothing to change');
  }
  const change: { active?: boolean; label?: string } = {};
  if (typeof input.active === 'boolean') {
    change.active = input.active;
  }
  if (label !== undefined) {
    change.label = label;
  }
  return toDomain(await (await brain(user, deps)).updateWebDomain(domain, change));
}
