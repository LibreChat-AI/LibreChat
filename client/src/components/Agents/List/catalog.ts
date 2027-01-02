import { useMemo } from 'react';
import { SectionIcons } from '@librechat/client';
import { PermissionBits } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Entry } from './types';
import { useGetAgentCategoriesQuery, useListAgentsInfiniteQuery } from '~/data-provider';
import { resolveAgentContact } from '~/components/Agents/AgentContact';
import { getViewerDescription } from '~/components/ui/Description';
import { useAuthContext, useLocalize } from '~/hooks';
import { ABILITY_IDS } from './abilities';

export interface Item extends Entry {
  agent: Agent;
}

export type Show = 'all' | 'mine' | 'shared';
export type Sort = 'updated' | 'oldest' | 'name';

export function useCategoryLabels(enabled = true): Map<string, string> {
  const localize = useLocalize();
  const { data } = useGetAgentCategoriesQuery({ enabled, staleTime: 15 * 60 * 1000 });
  return useMemo(
    () =>
      new Map(
        data
          ?.filter(({ value, label }) => value && label)
          .map(({ value, label }) => [
            value,
            label.startsWith('com_') ? localize(label as TranslationKeys) : label,
          ]),
      ),
    [data, localize],
  );
}

// Match the workspace page size. Further pages are requested by the grid on scroll.
const PAGE_SIZE = 25;

export function useAgentRows({
  enabled = true,
  q,
  show,
  category,
  ability,
  sort,
  unlisted,
}: {
  enabled?: boolean;
  q: string;
  show: Show;
  category?: string;
  ability?: string;
  sort: Sort | 'popular' | 'newest';
  unlisted?: boolean;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const labels = useCategoryLabels(enabled);
  const kind = ABILITY_IDS.find((id) => id === ability);
  const search = q.trim();
  const query = useListAgentsInfiniteQuery(
    {
      requiredPermission: PermissionBits.VIEW,
      summary: 1,
      limit: PAGE_SIZE,
      ...(search && { search }),
      ...(category && { category }),
      ...(kind && { ability: kind }),
      ...(show === 'mine' && { mine: 1 }),
      ...(show === 'shared' && { shared: 1 }),
      ...(sort !== 'updated' && { sort }),
      ...(unlisted && { unlisted: 1 }),
    },
    { enabled },
  );
  const agents = useMemo(() => {
    if (!query.data) return;
    const rows = new Map<string, Agent>();
    for (const page of query.data.pages) {
      for (const agent of page.data) rows.set(agent.id, agent);
    }
    return [...rows.values()];
  }, [query.data]);
  const items = useMemo(
    () =>
      agents?.map((agent): Item => {
        const contact = resolveAgentContact(agent);
        const category = agent.category ?? '';
        return {
          agent,
          id: agent.id,
          icon: SectionIcons.agents,
          image: agent.avatar?.filepath,
          name: agent.name || localize('com_agents_editor_untitled'),
          description: getViewerDescription(agent.description, user?.name).trim(),
          author:
            agent.author != null && agent.author === user?.id
              ? localize('com_ui_you')
              : contact?.name || contact?.email,
          category: labels.get(category) ?? category,
          abilities: ABILITY_IDS.filter((id) => agent.abilities?.includes(id)),
          updated: agent.updatedAt,
        };
      }),
    [agents, labels, localize, user?.id, user?.name],
  );
  return { query, items, labels, agents };
}
