import { Wrench } from 'lucide-react';
import { Link } from 'react-router-dom';
import { parseToolName } from '@librechat/chat';
import { useQuery } from '@tanstack/react-query';
import { useGetAllEffectivePermissionsQuery } from 'librechat-data-provider/react-query';
import { Tag, Button, ErrorCard, Skeleton, SectionIcons, InfoHoverCard } from '@librechat/client';
import {
  QueryKeys,
  Permissions,
  dataService,
  ResourceType,
  PermissionBits,
  hasPermissions,
  PermissionTypes,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type {
  ToolFix,
  ToolFixes,
  FixReason,
  TInsightsParams,
  TInsightsResponse,
  MCPServersListResponse,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import useUnifiedSidebarLinks from '~/hooks/Nav/useUnifiedSidebarLinks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useHasAccess, useLocalize } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useMCPServersQuery } from '~/data-provider';
import { getResponseStatus } from '~/utils/errors';
import { useUsagePeriod } from './period';
import { exact } from '../format';
import { cn } from '~/utils';
import Card from '../Card';

/** `server` marks what is set for a whole server. `check` marks an estimate from the ratings. */
type Advice = { title: TranslationKeys; text: TranslationKeys; server?: boolean; check?: boolean };

const advice: Record<FixReason, Advice> = {
  auth: { title: 'com_ui_fixes_auth', text: 'com_ui_fixes_auth_text', server: true },
  denied: { title: 'com_ui_fixes_denied', text: 'com_ui_fixes_denied_text', server: true },
  rate: { title: 'com_ui_fixes_rate', text: 'com_ui_fixes_rate_text', server: true },
  network: { title: 'com_ui_fixes_network', text: 'com_ui_fixes_network_text', server: true },
  input: { title: 'com_ui_fixes_input', text: 'com_ui_fixes_input_text' },
  busy: { title: 'com_ui_fixes_busy', text: 'com_ui_fixes_busy_text' },
  space: { title: 'com_ui_fixes_space', text: 'com_ui_fixes_space_text', server: true },
  timeout: { title: 'com_ui_fixes_timeout', text: 'com_ui_fixes_timeout_text', server: true },
  unknown_tool: { title: 'com_ui_fixes_unknown_tool', text: 'com_ui_fixes_unknown_tool_text' },
  cut_off: { title: 'com_ui_fixes_cut_off', text: 'com_ui_fixes_cut_off_text', check: true },
  off_topic: { title: 'com_ui_fixes_off_topic', text: 'com_ui_fixes_off_topic_text', check: true },
};

type Props = {
  agentId?: string;
  range: TInsightsResponse['range'];
  period: TInsightsParams['range'];
  locale: string;
};

/** The few places where tool calls that missed have something in common, above the charts. */
export default function Fixes({ agentId, range, period, locale }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { selection, expired } = useUsagePeriod(range, period, agentId);
  const scope = JSON.stringify([user?.tenantId, user?.id, user?.role, selection, range.to]);
  const query = useQuery<ToolFixes, { response?: { status?: number } }>(
    [QueryKeys.toolFixes, user?.tenantId, user?.id, user?.role, selection, range.to],
    () => dataService.getToolFixes(selection),
    { enabled: !!user?.id && !expired, cacheTime: 0, retry: false, refetchOnMount: 'always' },
  );
  const failure = useQueryFailure(query, scope);
  const error = failure?.error ?? query.error;
  const status =
    (error as { response?: { status?: number } } | null)?.response?.status ??
    getResponseStatus(error);
  if (!user?.id || expired || status === 401 || status === 403 || status === 404) return null;
  const { data } = query;
  return (
    <Card
      title={localize('com_ui_fixes')}
      hint={
        <InfoHoverCard
          icon="info"
          label={localize('com_ui_fixes_about')}
          content={<Help off={data?.checked === false} />}
        />
      }
    >
      {failure && (
        <ErrorCard
          inline
          className={data != null ? 'mb-3' : undefined}
          message={localize('com_ui_fixes_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {query.isLoading && !failure && <Skeleton className="h-24 rounded-lg" />}
      {data?.partial === true && (
        <p className="text-text-secondary mb-3 text-xs">{localize('com_ui_item_partial')}</p>
      )}
      {data?.items.length === 0 && (
        <p className="text-text-secondary text-sm">
          {data.minDays == null
            ? localize('com_ui_fixes_none')
            : localize('com_ui_fixes_short', { days: data.minDays })}
        </p>
      )}
      {data != null && data.items.length > 0 && (
        <List
          agentId={agentId}
          items={data.items}
          locale={locale}
          canOpenAgent={query.isSuccess && data.canOpenAgent === true}
        />
      )}
    </Card>
  );
}

function Help({ off }: { off: boolean }) {
  const localize = useLocalize();
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>{localize('com_ui_fixes_help')}</p>
      <p>{localize(off ? 'com_ui_fixes_check_off' : 'com_ui_fixes_check_help')}</p>
      <p className="text-text-secondary">{localize('com_ui_tool_results_privacy')}</p>
    </div>
  );
}

type Target = { to: string; label: TranslationKeys };

/** Where a line's button leads. Only a page that the viewer can open is offered. */
function useTarget(
  servers: MCPServersListResponse | undefined,
  canOpenAgent: boolean,
  agentId?: string,
) {
  /* Beside the chat these pages have no address: the route returns to the chat. */
  const workspace = useWorkspace();
  const sections = new Set(useUnifiedSidebarLinks().map(({ id }) => id));
  const mayEdit = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CREATE,
  });
  const { data: permissions } = useGetAllEffectivePermissionsQuery(ResourceType.MCPSERVER, {
    enabled: workspace && mayEdit,
  });
  return ({ agent, server }: ToolFix): Target | undefined => {
    if (!workspace) return;
    const id = agent?.id ?? agentId;
    if (
      id &&
      (agent ||
        !server ||
        !servers ||
        !Object.hasOwn(servers, server) ||
        !sections.has('mcp-builder'))
    ) {
      if (agentId && (!canOpenAgent || id !== agentId)) return;
      const to = `/workspace/agents?agent=${encodeURIComponent(id)}`;
      return sections.has('agents') ? { to, label: 'com_ui_fixes_open_agent' } : undefined;
    }
    if (server == null || !servers || !Object.hasOwn(servers, server)) return;
    if (!sections.has('mcp-builder')) return;
    const { dbId } = servers[server];
    const own = mayEdit && dbId ? permissions?.[dbId] : undefined;
    /* One from the configuration file, for example, has no page of its own, only a card. */
    if (own == null || !hasPermissions(own, PermissionBits.EDIT)) {
      return { to: '/workspace/mcp-builder', label: 'com_ui_fixes_open_servers' };
    }
    const to = `/workspace/mcp-builder?server=${encodeURIComponent(server)}`;
    return { to, label: 'com_ui_fixes_open_server' };
  };
}

function List({
  items,
  locale,
  agentId,
  canOpenAgent,
}: {
  items: ToolFixes['items'];
  locale: string;
  agentId?: string;
  canOpenAgent: boolean;
}) {
  const localize = useLocalize();
  const { data: servers } = useMCPServersQuery();
  const target = useTarget(servers, canOpenAgent, agentId);
  // Selected reports carry only normalized tool suffixes. Restore names
  // and destinations exclusively from servers this viewer can see.
  const aliases = agentId && servers ? buildServerNameAliases(Object.keys(servers)) : undefined;
  return (
    <ul className="divide-border-light -my-2.5 flex flex-col divide-y">
      {items.map((fix) => {
        if (fix.reason === 'other') {
          return (
            <li key="other" className="flex items-center justify-between gap-3 py-2.5 text-sm">
              <h3 className="font-medium">{localize('com_ui_schedule_consent_other_tools')}</h3>
              <div className="text-end tabular-nums">
                <div className="font-semibold">{exact(fix.count, locale)}</div>
                {fix.calls > fix.count && (
                  <div className="text-text-secondary text-xs">
                    {localize('com_ui_fixes_of_calls', { calls: exact(fix.calls, locale) })}
                  </div>
                )}
              </div>
            </li>
          );
        }
        const server = agentId && fix.server ? aliases?.get(fix.server) : fix.server;
        return (
          <Line
            key={JSON.stringify([fix.reason, fix.server, fix.tool, fix.agent?.id])}
            fix={fix}
            selected={!!agentId}
            locale={locale}
            target={target({ ...fix, server })}
            server={(server && servers?.[server]?.title?.trim()) || server}
          />
        );
      })}
    </ul>
  );
}

function Line({
  fix,
  selected,
  locale,
  server,
  target,
}: {
  fix: ToolFix;
  selected: boolean;
  locale: string;
  /** The name that the server has in the server list. */
  server?: string;
  target?: Target;
}) {
  const localize = useLocalize();
  const { reason, agent, agents, every } = fix;
  const { title, text, server: wide, check } = advice[reason];
  const { friendlyKey } = parseToolName(server == null ? (fix.tool ?? '') : '');
  const tool = friendlyKey ? localize(friendlyKey) : fix.tool;
  const count = exact(fix.count, locale);
  const calls = exact(fix.calls, locale);

  /** What the title names. The rest of the place goes with the facts. */
  const subject =
    (wide ? server : tool) ?? tool ?? server ?? (fix.server ? localize('com_ui_mcp_server') : '');
  const heading =
    agent && tool != null
      ? localize('com_ui_fixes_by_agent', { agent: agent.name, name: tool })
      : localize(title, { name: agent?.name ?? subject });
  const rest = tool ?? localize('com_ui_fixes_tools', { count: fix.tools });
  const place = !agent && subject === server ? rest : server;
  let who: string | undefined;
  if (!selected && !agent && every) who = localize('com_ui_fixes_every_agent');
  else if (!selected && !agent && agents != null && agents > 0)
    who = localize('com_ui_fixes_agents', { count: agents });
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const since =
    fix.since && localize('com_ui_fixes_since', { date: date.format(new Date(fix.since)) });
  const facts = [localize(text), place, who, since].filter(Boolean);

  let Icon = server == null ? Wrench : SectionIcons.mcp;
  if (agent) Icon = SectionIcons.agents;
  return (
    <li
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-2.5',
        target
          ? '@xl/insights:grid-cols-[auto_minmax(0,1fr)_auto_8rem]'
          : '@xl/insights:grid-cols-[auto_minmax(0,1fr)_auto]',
      )}
    >
      <span className="bg-surface-tertiary text-text-secondary hidden size-8 items-center justify-center rounded-lg @xl/insights:flex">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="text-text-primary text-sm font-medium break-words">{heading}</h3>
          {check && <Tag label={localize('com_ui_fixes_check')} variant="neutral" />}
        </div>
        <p className="text-text-secondary mt-0.5 text-xs break-words">{facts.join(' · ')}</p>
      </div>
      <div className="text-end tabular-nums">
        <div className="text-text-primary text-sm font-semibold">
          {check ? localize('com_ui_fixes_approximate', { number: count }) : count}
        </div>
        {fix.calls > fix.count && (
          <div className="text-text-secondary text-xs">
            {localize(check ? 'com_ui_fixes_of_checked' : 'com_ui_fixes_of_calls', { calls })}
          </div>
        )}
      </div>
      {target && (
        <Button
          asChild
          size="sm"
          variant="outline"
          className="justify-self-start @xl/insights:justify-self-end"
        >
          <Link
            className="no-underline"
            to={target.to}
            aria-label={`${localize(target.label)}: ${agent?.name ?? server ?? subject}`}
          >
            {localize(target.label)}
          </Link>
        </Button>
      )}
    </li>
  );
}
