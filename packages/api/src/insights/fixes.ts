import {
  fixReasons,
  UNKNOWN_TOOL,
  OTHER_TOOLS,
  splitMCPToolKey,
  normalizeServerName,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { FixReason, ToolFix, ToolFixes, TInsightsFixes } from 'librechat-data-provider';
import type { UsageMethods } from '@librechat/data-schemas';

type Calls = Awaited<ReturnType<UsageMethods['getUsageCalls']>>;
type Group = Calls['calls'][number];
type Field = Group['misses'][number]['field'];
type Rules = Omit<TInsightsFixes, 'minDoubt'>;

/** As many as an administrator can take in at a glance above the charts. */
const LINES = 5;
/** Misses belong to an agent when it makes nearly all of them, but less than half of the calls.
 *  Fixed, unlike the limits in `interface.insights.fixes`: those decide what makes a line, while
 *  these only choose whether the line names the agent or the tool. The misses show either way. */
const AGENT_MISSES = 0.8;
const AGENT_CALLS = 0.5;

/** What is counted for a reason, when that is not a field of the same name. */
const fields: Partial<Record<FixReason, Field[]>> = {
  unknown_tool: ['unstarted'],
  off_topic: ['nothing_relevant', 'wrong_target'],
};
const checks = new Set<FixReason>(['cut_off', 'off_topic']);

function missesFor(reason: FixReason, misses: Group['misses']) {
  const counted = fields[reason] ?? [reason];
  const found = misses.filter(({ field }) => counted.some((name) => name === field));
  return {
    count: found.reduce((sum, { count }) => sum + count, 0),
    days: found.flatMap(({ days }) => days.map((day) => day.getTime())),
  };
}

/** The calls of one tool by one agent, seen for one reason. */
interface Part {
  tool: string;
  server?: string;
  agentId: string;
  calls: number;
  count: number;
  days: number[];
  first?: number;
}

function by<T>(items: T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    if (name == null) continue;
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

const total = (parts: Part[], field: 'calls' | 'count') =>
  parts.reduce((sum, part) => sum + part[field], 0);

const toolsOf = (parts: Part[]) =>
  new Set(parts.filter(({ count }) => count > 0).map(({ tool }) => tool));

/** The one agent that nearly all misses come from, if others use the tool more. */
function dominant(
  parts: Part[],
  agents: Calls['agents'],
): { agent: { id: string; name: string }; parts: Part[] } | undefined {
  const count = total(parts, 'count');
  const calls = total(parts, 'calls');
  for (const [id, own] of by(parts, ({ agentId }) => agentId)) {
    const name = agents.get(id);
    if (
      name != null &&
      total(own, 'count') >= count * AGENT_MISSES &&
      total(own, 'calls') < calls * AGENT_CALLS
    ) {
      return { agent: { id, name }, parts: own };
    }
  }
}

/** Groups the misses of a period by what they have in common, the largest group first. */
export function findFixes(
  { calls: groups, agents, servers }: Calls,
  { minCalls, minDays, minDoubtShare }: Rules,
  selected = false,
): ToolFixes['items'] {
  const aliases = buildServerNameAliases(servers);
  const known = servers.map(normalizeServerName);
  const named = groups
    .filter((group) => !selected || group.tool !== OTHER_TOOLS)
    .map((group) => {
      const [tool, segment] = splitMCPToolKey(group.tool, known);
      return { ...group, tool, server: segment && (aliases.get(segment) ?? segment) };
    });

  /** One line for a place, if enough calls missed there on enough days. */
  const line = (
    reason: FixReason,
    parts: Part[],
    place: Pick<ToolFix, 'agent' | 'server' | 'tool'>,
  ): ToolFix | undefined => {
    const count = total(parts, 'count');
    // A background call that ended in this period may have been counted in the one before.
    const calls = Math.max(count, total(parts, 'calls'));
    const days = new Set(parts.flatMap((part) => part.days));
    if (count < minCalls || days.size < minDays) return;
    if (checks.has(reason) && count < calls * minDoubtShare) return;
    const saved = parts.filter(({ agentId }) => agentId !== '');
    const missed = new Set(saved.filter((part) => part.count > 0).map(({ agentId }) => agentId));
    const users = new Set(saved.map(({ agentId }) => agentId));
    const since = Math.min(...days);
    const before = parts.some(({ first }) => first != null && first < since);
    return {
      reason,
      count,
      calls,
      ...place,
      tools: toolsOf(parts).size,
      ...(!selected && {
        agents: [...missed].filter((id) => agents.has(id)).length,
        every: users.size > 1 && [...users].every((id) => missed.has(id) && agents.has(id)),
      }),
      ...(before && { since: new Date(since).toISOString().slice(0, 10) }),
    };
  };

  const find = (reason: FixReason): (ToolFix | undefined)[] => {
    const parts = named
      .filter(({ tool }) => (tool === UNKNOWN_TOOL) === (reason === 'unknown_tool'))
      .map(
        ({ misses, uses, rated, first, ...part }): Part => ({
          ...part,
          first: first?.getTime(),
          calls: checks.has(reason) ? rated : uses,
          ...missesFor(reason, misses),
        }),
      )
      .filter((part) => part.count > 0 || part.calls > 0);

    // A tool that no agent has can only be put right in the agent that calls it.
    if (reason === 'unknown_tool') {
      return [...by(parts, ({ agentId }) => agentId)].map(([id, own]) => {
        const name = agents.get(id);
        return name == null ? undefined : line(reason, own, { agent: { id, name } });
      });
    }

    const lines: (ToolFix | undefined)[] = [];
    const covered = new Set<string>();
    for (const [server, own] of by(parts, (part) => part.server)) {
      if (toolsOf(own).size < 2) continue;
      const found = line(reason, own, { server });
      if (!found) continue;
      lines.push(found);
      covered.add(server);
    }
    const rest = parts.filter(({ server }) => server == null || !covered.has(server));
    for (const own of by(rest, ({ server, tool }) => JSON.stringify([server, tool])).values()) {
      const [{ server, tool }] = own;
      const place = { tool, ...(server != null && { server }) };
      const main = dominant(own, agents);
      lines.push(
        (main && line(reason, main.parts, { ...place, agent: main.agent })) ??
          line(reason, own, place),
      );
    }
    return lines;
  };

  const items: ToolFixes['items'] = fixReasons.flatMap(find).filter((fix) => fix != null);
  const other = selected && groups.find((group) => group.tool === OTHER_TOOLS);
  if (other) {
    const days = new Set<number>();
    let count = 0;
    for (const reason of fixReasons) {
      const misses = missesFor(reason, other.misses);
      if (checks.has(reason) && misses.count < other.rated * minDoubtShare) continue;
      count += misses.count;
      for (const day of misses.days) days.add(day);
    }
    if (count >= minCalls && days.size >= minDays) {
      items.push({ reason: 'other', count, calls: Math.max(count, other.uses) });
    }
  }
  return items.sort((a, b) => b.count - a.count).slice(0, LINES);
}
