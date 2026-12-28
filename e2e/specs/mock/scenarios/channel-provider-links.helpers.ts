import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type {
  ChannelProviderSummary,
  ChannelLinkProvider,
  ChannelProviderLink,
} from 'librechat-data-provider';
import { accountButton, visible } from './ui-scale.helpers';

/** A stored link: what the API projects, plus whether the server counts it as active. */
type Stored = ChannelProviderLink & { provider: ChannelLinkProvider; counted: boolean };

export const PAGE_SIZE = 4;
const day = 24 * 60 * 60 * 1000;

const slack = (
  linkId: string,
  agentId: string,
  workspaceName: string,
  state: 'active' | 'pending',
): Stored => ({
  provider: 'slack',
  linkId,
  revision: linkId + '-r1',
  scopeType: 'agent',
  agentId,
  actorHandle: 'U0' + linkId.toUpperCase(),
  workspaceName,
  state,
  ...(state === 'pending' && { reason: 'awaiting_confirmation' as const }),
  expiresAtMs: Date.UTC(2027, 0, 15),
  counted: state === 'active',
});

const discord = (
  linkId: string,
  link: Partial<ChannelProviderLink> & Pick<ChannelProviderLink, 'state'>,
  counted: boolean,
): Stored => ({
  provider: 'discord',
  linkId,
  revision: linkId + '-r1',
  scopeType: 'channel',
  expiresAtMs: Date.UTC(2027, 1, 1) + day,
  ...link,
  counted,
});

/** Slack: two active links and one awaiting confirmation. Discord: seven rows over two pages,
 *  three counted as active, one of which moved its binding and needs attention. */
export function seedLinks(): Stored[] {
  return [
    slack('s1', 'agent_support', 'Acme Corp', 'active'),
    slack('s2', 'agent_research', 'Globex', 'active'),
    slack('s3', 'agent_support', 'Acme Corp', 'pending'),
    discord(
      'd1',
      { state: 'active', workspaceName: 'Example Guild', channelName: 'support' },
      true,
    ),
    discord('d2', { state: 'active', workspaceName: 'Design Guild', channelName: 'general' }, true),
    discord(
      'd3',
      {
        state: 'unavailable',
        reason: 'binding_changed',
        workspaceName: 'Example Guild',
        channelName: 'announcements',
      },
      true,
    ),
    discord(
      'd4',
      {
        state: 'pending',
        reason: 'awaiting_confirmation',
        workspaceName: 'Example Guild',
        channelName: 'help',
      },
      false,
    ),
    discord('d5', { state: 'expired', workspaceName: 'Old Guild', channelName: 'random' }, false),
    discord('d6', { state: 'revoked', workspaceName: 'Old Guild', channelName: 'archive' }, false),
    discord('d7', { state: 'unavailable', reason: 'server_disconnected' }, false),
  ];
}

function summarize(rows: Stored[], provider: ChannelLinkProvider): ChannelProviderSummary | null {
  const own = rows.filter((row) => row.provider === provider);
  if (!own.length) return null;
  const activeCount = own.filter((row) => row.counted).length;
  const attentionCount = own.filter((row) => row.counted && row.state === 'unavailable').length;
  let status: ChannelProviderSummary['status'] = 'inactive';
  if (attentionCount) status = 'attention';
  else if (activeCount) status = 'active';
  return { provider, activeCount, attentionCount, totalCount: own.length, status };
}

/** The API shape: the provider and the server's own count stay behind. */
function project(row: Stored): ChannelProviderLink {
  const link: ChannelProviderLink & Partial<Pick<Stored, 'provider' | 'counted'>> = { ...row };
  delete link.provider;
  delete link.counted;
  return link;
}

/** The legacy flat list the pre-grouping client reads, over the same rows. */
function legacy(row: Stored) {
  const state = row.state === 'pending' ? 'accepted' : row.state;
  if (row.provider === 'discord')
    return {
      provider: 'discord',
      linkId: row.linkId,
      revision: row.revision,
      state,
      ...(row.workspaceName &&
        row.channelName && {
          destination: { guild: row.workspaceName, channel: row.channelName },
        }),
    };
  return {
    linkId: row.linkId,
    revision: row.revision,
    state,
    expiresAtMs: row.expiresAtMs,
    identity: {
      tenantId: 'tenant',
      channelId: 'channel-' + row.linkId,
      channelRevision: 'c-rev',
      teamId: 'T0' + row.linkId.toUpperCase(),
      externalUserId: row.actorHandle ?? '',
      agentId: row.agentId ?? '',
    },
  };
}

const agents: Record<string, string> = {
  agent_support: 'Support agent',
  agent_research: 'Research agent',
};

/**
 * Serves the channel link endpoints from `rows` in memory, so revocations change what the next
 * summary and page reads return. The summary lists Discord first on purpose: the client orders.
 */
export async function routeLinks(page: Page, rows: Stored[]) {
  const calls = { revoke: [] as unknown[], revokeAll: [] as unknown[] };
  await page.route('**/api/agents/agent_*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    if (!agents[id]) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { id, name: agents[id], provider: 'openAI', model: 'gpt-4o' } });
  });
  await page.route('**/api/channels/links**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const parts = url.pathname.split('/').slice(4);
    if (req.method() === 'GET' && parts.length === 0)
      return route.fulfill({ json: rows.map(legacy) });
    if (req.method() === 'GET' && parts[0] === 'summary')
      return route.fulfill({
        json: { providers: [summarize(rows, 'discord'), summarize(rows, 'slack')].filter(Boolean) },
      });
    const provider = parts[0] as ChannelLinkProvider;
    const own = rows.filter((row) => row.provider === provider);
    if (req.method() === 'GET') {
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const end = start + PAGE_SIZE;
      return route.fulfill({
        json: {
          provider,
          items: own.slice(start, end).map(project),
          nextCursor: end < own.length ? String(end) : null,
        },
      });
    }
    if (req.method() === 'DELETE' && parts[1]) {
      const body = req.postDataJSON() as { revision: string };
      calls.revoke.push({ provider, linkId: parts[1], ...body });
      const row = own.find((item) => item.linkId === parts[1]);
      if (!row || row.revision !== body.revision)
        return route.fulfill({ status: 409, json: { error: { code: 'changed' } } });
      Object.assign(row, { state: 'revoked', counted: false, revision: row.revision + '+' });
      return route.fulfill({
        json: { provider, linkId: row.linkId, state: 'revoked', revision: row.revision },
      });
    }
    if (req.method() === 'DELETE') {
      const body = req.postDataJSON() as { expectedActiveCount: number };
      calls.revokeAll.push({ provider, ...body });
      const active = own.filter((row) => row.counted);
      if (active.length !== body.expectedActiveCount)
        return route.fulfill({
          status: 409,
          json: { error: { code: 'changed', activeCount: active.length } },
        });
      for (const row of active) Object.assign(row, { state: 'revoked', counted: false });
      return route.fulfill({ json: { provider, revokedCount: active.length } });
    }
    return route.fulfill({ status: 404, json: { error: { code: 'unknown_provider' } } });
  });
  return calls;
}

/** Settings > Integrations. Below the drawer breakpoint the panel opens on its tab list. */
export async function openIntegrations(page: Page): Promise<Locator> {
  await page.goto('/c/new');
  await (await accountButton(page)).click();
  await visible(page, 'nav-settings').click();
  const settings = page.getByRole('dialog', { name: /Settings/i });
  await settings.getByRole('tab', { name: 'Integrations', exact: true }).click();
  await expect(
    settings
      .getByRole('tab', { name: 'Integrations', exact: true, selected: true })
      .or(
        settings
          .getByRole('button', { name: 'Back', exact: true })
          .filter({ hasText: 'Integrations' }),
      ),
  ).toBeVisible();
  return settings;
}
