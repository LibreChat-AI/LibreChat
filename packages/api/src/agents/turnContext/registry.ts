import { isMemoryAgentEnabled } from '@librechat/data-schemas';
import type { IContextEntry } from '@librechat/data-schemas';
import type { ContextAgent } from '../systemParts';
import { agentHasInlineMemoryTools, formatMemoryContext } from '../memory';
import { applyMemoryDiff, diffMemory, renderMemoryUpdate } from './memory';
import { QUEUED_CODE_FILES_CONTEXT_KEY } from '~/files/code/queued';
import { AGENT_TEMPORAL_INSTRUCTIONS_KEY } from '../contextUpdates';
import { generateArtifactsPrompt } from '~/prompts';
import { ContextPartKeys } from '../systemParts';

/** One source state; `value` null means the source is switched off. */
export type ContextEntry = IContextEntry;

export interface TurnContextAgent extends ContextAgent {
  id?: string;
  provider?: string;
  artifacts?: string;
  tools?: unknown[];
  memoryToolsRegistered?: boolean;
}

/** What the sources read, sampled once when the user sends the message. */
export interface SendSnapshot {
  agent: TurnContextAgent;
  /** Formatted memory the agent may see; undefined while memory is unavailable. */
  memory?: string;
}

/**
 * A context source:
 * - `state`: the model keeps knowing its value; the segment anchor carries it in
 *   the system prompt and a change is announced once, on the message sent with it;
 * - `message`: describes only the message sent with it.
 *
 * `whenOff` decides what switching a state source off does: `announce` says so,
 * `withhold` keeps its text out of the whole request.
 */
export interface ContextSource {
  /** Exact key, or a prefix ending in `:` that owns every key starting with it. */
  key: string;
  kind: 'state' | 'message';
  whenOff?: 'announce' | 'withhold';
  collect: (snapshot: SendSnapshot) => Iterable<[string, string]>;
  /**
   * The value an update stores for a state source whose live value changed, when it is
   * smaller than the live value. `undefined` means nothing changed. Without it the live
   * value is stored.
   */
  diff?: (previous: string | null, live: string | null) => string | null | undefined;
  /** The state after an update stored by `diff`; without `diff` the stored value is the state. */
  apply?: (previous: string | null, stored: string) => string;
  /** System prompt text of an anchored value; omitted when the anchor states it elsewhere. */
  renderAnchor?: (key: string, value: string, agent: TurnContextAgent) => string;
  /** The update line(s); `previous` is what the model knew before, null when nothing. */
  renderUpdate: (
    key: string,
    value: string | null,
    previous: string | null,
    agent: TurnContextAgent,
  ) => string;
}

/** The request fields a send-time snapshot reads. */
export interface SnapshotRequest {
  config?: { memory?: Parameters<typeof isMemoryAgentEnabled>[0] } | null;
}

/**
 * Samples the primary agent's sources when the user sends a message.
 * @param memories - the primary agent's formatted memories; undefined while unavailable
 */
export function createSendSnapshot({
  agent,
  req,
  memories,
}: {
  agent: TurnContextAgent;
  req: SnapshotRequest;
  memories?: { withKeys?: string; withoutKeys?: string } | null;
}): SendSnapshot {
  return {
    agent,
    memory:
      memories != null
        ? formatMemoryContext(
            agentHasInlineMemoryTools(agent) ? memories.withKeys : memories.withoutKeys,
            {
              announceEmpty:
                agentHasInlineMemoryTools(agent) || isMemoryAgentEnabled(req.config?.memory),
            },
          )
        : undefined,
  };
}

/** System prompt parts the anchor owns for an agent whose context is ledgered. */
export const LEDGER_PART_KEYS: readonly string[] = [
  ContextPartKeys.memoryGuard,
  ContextPartKeys.artifacts,
  ContextPartKeys.skills,
  ContextPartKeys.project,
  ContextPartKeys.memory,
  ContextPartKeys.rag,
];

function contributedPart(key: string) {
  return ({ agent }: SendSnapshot): Array<[string, string]> => {
    const text = agent.contextParts?.[key];
    return text ? [[key, text]] : [];
  };
}

const identity = (_key: string, value: string) => value;

/** Replaces any earlier version, or announces the source no longer applies. */
function describeText(label: (key: string) => string) {
  return (key: string, value: string | null, previous: string | null, agent: TurnContextAgent) => {
    if (value == null) {
      return `${label(key)} no longer applies.`;
    }
    const heading = previous == null ? label(key) : `${label(key)} (replaces any earlier version)`;
    return `${heading}:\n${renderAnchorText(key, value, agent)}`;
  };
}

const runtimeName = (key: string) => key.slice(ContextPartKeys.runtimePrefix.length);

/** Registry order is the order of lines in an update and of parts in a new anchor. */
const SOURCES: ContextSource[] = [
  {
    key: ContextPartKeys.memoryGuard,
    kind: 'state',
    collect: contributedPart(ContextPartKeys.memoryGuard),
    renderAnchor: identity,
    renderUpdate: describeText(() => 'Memory tool guidance'),
  },
  {
    key: ContextPartKeys.artifacts,
    kind: 'state',
    /** Stored as the mode: the prompt is long and fully determined by it. */
    collect: ({ agent }) =>
      agent.contextParts?.[ContextPartKeys.artifacts] && typeof agent.artifacts === 'string'
        ? [[ContextPartKeys.artifacts, agent.artifacts]]
        : [],
    renderAnchor: (_key, mode, agent) =>
      generateArtifactsPrompt({ endpoint: agent.provider ?? '', artifacts: mode as never }) ?? '',
    renderUpdate: describeText(() => 'Artifacts instructions'),
  },
  {
    key: ContextPartKeys.skills,
    kind: 'state',
    collect: contributedPart(ContextPartKeys.skills),
    renderAnchor: identity,
    renderUpdate: describeText(() => 'Skills catalog'),
  },
  {
    key: ContextPartKeys.project,
    kind: 'state',
    collect: contributedPart(ContextPartKeys.project),
    renderAnchor: identity,
    renderUpdate: describeText(() => 'Project guidance'),
  },
  {
    key: ContextPartKeys.runtimePrefix,
    kind: 'state',
    collect: ({ agent }) =>
      Object.entries(agent.dynamicToolContextMap ?? {}).flatMap(
        ([name, text]): Array<[string, string]> =>
          typeof text === 'string' && text !== '' && name !== QUEUED_CODE_FILES_CONTEXT_KEY
            ? [[`${ContextPartKeys.runtimePrefix}${name}`, text]]
            : [],
      ),
    renderAnchor: identity,
    renderUpdate: describeText((key) =>
      runtimeName(key) === AGENT_TEMPORAL_INSTRUCTIONS_KEY
        ? 'Agent instructions'
        : `Runtime context for the \`${runtimeName(key)}\` tool`,
    ),
  },
  {
    key: ContextPartKeys.memory,
    kind: 'state',
    /** Memory the user switched off reaches the model nowhere, not even from earlier turns. */
    whenOff: 'withhold',
    collect: ({ memory }) => (memory ? [[ContextPartKeys.memory, memory]] : []),
    renderAnchor: identity,
    /** An update stores which entries were added, changed or removed, not the whole memory. */
    diff: diffMemory,
    apply: applyMemoryDiff,
    renderUpdate: renderMemoryUpdate,
  },
  {
    /**
     * Stored with its message and replayed, like the file context bound to the message that
     * carried the files: retrieval cannot be repeated byte for byte on a later turn.
     */
    key: ContextPartKeys.rag,
    kind: 'message',
    /** Retrieval finishes after the history pass; the plan adds it (`setRetrievedContext`). */
    collect: () => [],
    renderUpdate: (_key, value) => value ?? '',
  },
  {
    key: QUEUED_CODE_FILES_CONTEXT_KEY,
    kind: 'message',
    collect: ({ agent }) => {
      const text = agent.dynamicToolContextMap?.[QUEUED_CODE_FILES_CONTEXT_KEY];
      return typeof text === 'string' && text !== '' ? [[QUEUED_CODE_FILES_CONTEXT_KEY, text]] : [];
    },
    renderUpdate: (_key, value) => value ?? '',
  },
];

function findSourceIndex(key: string): number {
  const exact = SOURCES.findIndex((source) => source.key === key);
  if (exact >= 0) {
    return exact;
  }
  return SOURCES.findIndex((source) => source.key.endsWith(':') && key.startsWith(source.key));
}

export function findContextSource(key: string): ContextSource | undefined {
  return SOURCES[findSourceIndex(key)];
}

/** Registry order; keys of one prefix source by name. */
export function compareContextKeys(a: string, b: string): number {
  const rank = findSourceIndex(a) - findSourceIndex(b);
  if (rank !== 0 || a === b) {
    return rank;
  }
  return a < b ? -1 : 1;
}

/** Evaluates every source at send time. */
export function collectLiveContext(snapshot: SendSnapshot): Map<string, string> {
  const live = new Map<string, string>();
  for (const source of SOURCES) {
    for (const [key, value] of source.collect(snapshot)) {
      live.set(key, value);
    }
  }
  return live;
}

/** System prompt text of an anchored value; empty for sources the anchor states elsewhere. */
export function renderAnchorText(key: string, value: string, agent: TurnContextAgent): string {
  const source = findContextSource(key);
  if (source == null) {
    return '';
  }
  return source.renderAnchor?.(key, value, agent) ?? '';
}

/** Keys of `withhold` sources that are off now: their text reaches the model nowhere. */
export function getWithheldKeys(
  live: ReadonlyMap<string, string>,
  known: Iterable<string>,
): Set<string> {
  const withheld = new Set<string>();
  const candidates = [...SOURCES.map(({ key }) => key), ...known];
  for (const key of candidates) {
    if (findContextSource(key)?.whenOff === 'withhold' && !live.has(key)) {
      withheld.add(key);
    }
  }
  return withheld;
}
