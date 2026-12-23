import { defaultAgentCategories } from '@librechat/data-schemas';
import {
  PermissionBits,
  isReservedAgentCategory,
  AGENT_CATEGORY_MAX_LENGTH,
} from 'librechat-data-provider';
import type { TAgentCategoriesConfig, TMarketplaceCategory } from 'librechat-data-provider';
import type { AgentCategory, AgentCategoryCount } from '@librechat/data-schemas';
import type { AgentListAccessDeps, AgentListUser } from './listing';
import { getAgentListAccess } from './listing';

/** The category an agent gets when none is chosen, so it is always offered. */
const FALLBACK = 'general';

type CategoryRow = Pick<AgentCategory, 'value' | 'label' | 'description' | 'order'> & {
  agentCount: number;
};

/** The closing `all` entry carries no count. */
type ListedCategory = Omit<TMarketplaceCategory, 'count'> & { count?: number };

export type AgentCategoriesDeps<U extends AgentListUser = AgentListUser> =
  AgentListAccessDeps<U> & {
    getCategoriesWithCounts: () => Promise<CategoryRow[]>;
    countAgentCategories: (agentIds: string[] | null) => Promise<AgentCategoryCount[]>;
    countPromotedAgents: () => Promise<number>;
  };

const fold = (value: string) => value.trim().toLowerCase();

/**
 * The stored categories with the configured list applied: stored rows first, changed in place by
 * an entry of the same value, then new entries in the order of the list, then categories that are
 * no longer offered but still set on an agent in `used`.
 */
export function resolveAgentCategories(
  config: TAgentCategoriesConfig,
  rows: CategoryRow[],
  used: AgentCategoryCount[],
): ListedCategory[] {
  const counts = new Map(used.map(({ value, count }) => [value, count]));
  const builtins = new Map(
    defaultAgentCategories.map((item) => [
      item.value,
      { ...item, agentCount: counts.get(item.value) ?? 0 },
    ]),
  );
  const known = new Map<string, CategoryRow>([
    ...builtins,
    ...rows.map((row): [string, CategoryRow] => [row.value, row]),
  ]);

  const entries = new Map<string, NonNullable<TAgentCategoriesConfig['list']>[number]>();
  for (const entry of config.list ?? []) {
    const key = fold(entry.value);
    if (!entries.has(key)) {
      entries.set(key, entry);
    }
  }

  const kept = (value: string) => value === FALLBACK || entries.has(value);
  const stored = new Set(rows.map((row) => fold(row.value)));
  const base = [
    ...rows.filter(
      ({ value }) =>
        config.enableDefaultCategories !== false || !builtins.has(value) || kept(value),
    ),
    ...[...builtins.values()].filter(({ value }) => !stored.has(value) && kept(value)),
  ].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const listed: ListedCategory[] = base.map((row) => {
    const entry = entries.get(fold(row.value));
    entries.delete(fold(row.value));
    return {
      value: row.value,
      label: entry?.label || row.label,
      count: row.agentCount,
      description: entry?.description ?? row.description,
    };
  });
  for (const { value, label, description } of entries.values()) {
    listed.push({
      value,
      label: label || value,
      count: counts.get(value) ?? 0,
      description: description ?? '',
    });
  }

  const offered = new Set(listed.map(({ value }) => value));
  const leftovers = used
    .filter(
      ({ value }) =>
        value.trim() !== '' &&
        value.length <= AGENT_CATEGORY_MAX_LENGTH &&
        !offered.has(value) &&
        !isReservedAgentCategory(value),
    )
    .sort((a, b) => a.value.localeCompare(b.value));
  for (const { value, count } of leftovers) {
    const row = known.get(value);
    listed.push({
      value,
      label: row?.label ?? value,
      count,
      description: row?.description ?? '',
    });
  }
  return listed;
}

/**
 * The categories one user is offered. Without a config they are the stored rows; with one, the
 * categories still in use are read only from agents this user can open.
 */
export async function listAgentCategories<U extends AgentListUser>(
  user: U,
  config: TAgentCategoriesConfig | undefined,
  deps: AgentCategoriesDeps<U>,
): Promise<ListedCategory[]> {
  const readUsed = async () => {
    const { accessibleIds } = await getAgentListAccess(user, PermissionBits.VIEW, deps, {
      includeEditable: false,
    });
    return deps.countAgentCategories(accessibleIds);
  };
  const [rows, promoted, used] = await Promise.all([
    deps.getCategoriesWithCounts(),
    deps.countPromotedAgents(),
    config ? readUsed() : [],
  ]);

  const listed: ListedCategory[] = config
    ? resolveAgentCategories(config, rows, used)
    : rows.map(({ value, label, agentCount, description }) => ({
        value,
        label,
        count: agentCount,
        description,
      }));
  if (promoted > 0) {
    listed.unshift({
      value: 'promoted',
      label: 'Promoted',
      count: promoted,
      description: 'Our recommended agents',
    });
  }
  listed.push({ value: 'all', label: 'All', description: 'All available agents' });
  return listed;
}
