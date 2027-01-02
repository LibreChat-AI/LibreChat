import {
  SectionIcons,
  EmptyState,
  BarList,
  Donut,
  MeterSwatch,
  SegmentedMeter,
} from '@librechat/client';
import type { TEndpointsConfig, TInsightsResponse } from 'librechat-data-provider';
import { currency, exact, modelKey, modelLabel, percent } from './format';
import { agentAvatar } from './avatar';
import { useLocalize } from '~/hooks';
import Card from './Card';

/** Known endpoints keep one hue wherever they appear. */
const endpointSlots: Record<string, number> = {
  agents: 1,
  openAI: 2,
  anthropic: 3,
  google: 4,
  azureOpenAI: 5,
  bedrock: 6,
  assistants: 7,
};

/** Relative tolerance for floating-point drift because the server adds the same costs in two orders. */
const tolerance = 1e-10;

/**
 * Where the period's spend went, by the model that ran; responses when no spend is recorded.
 * The list is trimmed to the ranking limit, so the whole comes from the period's own totals and
 * Other holds everything the named models do not.
 */
export function Models({
  data,
  locale,
  endpointsConfig,
}: {
  data: TInsightsResponse;
  locale: string;
  endpointsConfig?: TEndpointsConfig;
}) {
  const localize = useLocalize();
  const priced = data.models.some((row) => row.cost != null);
  const measure = (row: TInsightsResponse['models'][number]) =>
    priced ? (row.cost ?? 0) : row.messages;
  const shown = data.models.slice(0, 4);
  const listed = data.models.reduce((sum, row) => sum + measure(row), 0);
  const total = Math.max(
    listed,
    (priced ? data.summary.totalCost : data.quality.responses) ?? listed,
  );
  const rest = total - shown.reduce((sum, row) => sum + measure(row), 0);
  const display = (value: number) => (priced ? currency(value, locale) : exact(value, locale));
  const slices = shown.map((row, index) => ({
    id: modelKey(row, 'unknown'),
    label:
      modelLabel(row.model, row.endpoint, endpointsConfig, priced) ||
      localize(row.unavailableAgent ? 'com_ui_agent_unavailable' : 'com_insights_unknown'),
    value: measure(row),
    display: display(measure(row)),
    slot: index + 1,
  }));
  if (rest > total * tolerance) {
    slices.push({
      id: 'other',
      label: localize('com_insights_other_share'),
      value: rest,
      display: display(rest),
      slot: 0,
    });
  }

  return (
    <Card
      title={localize(priced ? 'com_insights_spend_by_model' : 'com_insights_responses_by_model')}
    >
      {total === 0 ? (
        <EmptyState icon={SectionIcons.insights} title={localize('com_insights_empty_period')} />
      ) : (
        <Donut
          striped
          slices={slices}
          total={display(total)}
          totalLabel={localize('com_insights_total')}
          label={localize(
            priced ? 'com_insights_spend_by_model' : 'com_insights_responses_by_model',
          )}
          percent={(share) => percent(share, locale)}
        />
      )}
    </Card>
  );
}

/** The agents people started the most conversations with. */
export function Agents({
  data,
  locale,
  limit = 6,
}: {
  data: TInsightsResponse;
  locale: string;
  limit?: number;
}) {
  const localize = useLocalize();
  const avatars = new Map(data.agents.map((agent) => [agent.id, agent.avatar]));
  const rows = data.topAgents.slice(0, limit);
  return (
    <Card title={localize('com_insights_top_agents')}>
      {rows.length === 0 ? (
        <EmptyState
          icon={SectionIcons.insights}
          title={localize('com_insights_no_agent_activity')}
        />
      ) : (
        <BarList
          striped
          label={localize('com_insights_top_agents')}
          rows={rows.map((row) => {
            const name = row.name.trim() || localize('com_ui_agent_unavailable');
            return {
              id: row.id,
              label: name,
              leading: agentAvatar({ id: row.id, name, avatar: avatars.get(row.id) }),
              value: row.conversations,
              display: exact(row.conversations, locale),
              detail: localize('com_insights_agent_users', { count: row.users }),
            };
          })}
        />
      )}
    </Card>
  );
}

/** How the deployment's conversations split across endpoints. */
export function Endpoints({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  /** The list is trimmed to the ranking limit, so the whole is every conversation started. */
  const total = Math.max(
    data.summary.totalConversations,
    data.endpoints.reduce((sum, row) => sum + row.conversations, 0),
  );
  const named = data.endpoints.slice(0, 5);
  const other = total - named.reduce((sum, row) => sum + row.conversations, 0);
  /** A custom endpoint takes the first hue no known endpoint on screen holds. */
  const taken = new Set(named.map((row) => endpointSlots[row.endpoint]).filter(Boolean));
  const free = [1, 2, 3, 4, 5, 6, 7].filter((slot) => !taken.has(slot));
  const segments = named.map((row) => ({
    id: row.endpoint || 'unknown',
    label: row.endpoint || localize('com_insights_unknown'),
    value: row.conversations,
    slot: endpointSlots[row.endpoint] ?? free.shift() ?? 8,
    hatched: false,
  }));
  if (other > 0) {
    segments.push({
      id: 'other',
      label: localize('com_insights_other_share'),
      value: other,
      slot: 8,
      hatched: true,
    });
  }

  return (
    <Card title={localize('com_insights_endpoints')}>
      {total === 0 ? (
        <EmptyState icon={SectionIcons.insights} title={localize('com_insights_empty_period')} />
      ) : (
        <>
          <SegmentedMeter striped max={total} segments={segments} />
          <ul className="mt-5 flex flex-col gap-2.5 text-sm">
            {segments.map((segment) => (
              <li key={segment.id} className="flex min-w-0 items-center gap-2">
                <MeterSwatch segment={segment} />
                <span className="text-text-primary min-w-0 flex-1 truncate">{segment.label}</span>
                <span className="text-text-primary font-medium tabular-nums">
                  {exact(segment.value, locale)}
                </span>
                <span className="text-text-secondary w-10 text-end text-xs tabular-nums">
                  {percent(segment.value / total, locale)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
