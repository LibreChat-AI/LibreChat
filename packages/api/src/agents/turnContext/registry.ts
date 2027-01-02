import { z } from 'zod';
import { createHash } from 'crypto';
import { Tools } from 'librechat-data-provider';
import { isMemoryAgentEnabled } from '@librechat/data-schemas';
import type { IContextEntry } from '@librechat/data-schemas';
import type { MemoryAccess } from 'librechat-data-provider';
import type { LiveToolGroups, ToolPlanAgent } from './tools';
import type { ContextAgent } from '../systemParts';
import {
  TOOL_GROUP_PREFIX,
  findHiddenGroups,
  isToolGroupKey,
  listRemovableTools,
  renderToolGroupUpdate,
} from './tools';
import { applyMemoryDiff, diffMemory, renderMemoryUpdate } from './memory';
import { QUEUED_CODE_FILES_CONTEXT_KEY } from '~/files/code/queued';
import { AGENT_TEMPORAL_INSTRUCTIONS_KEY } from '../contextUpdates';
import { generateArtifactsPrompt, visualsPrompt } from '~/prompts';
import { formatMemoryContext, getMemoryAccess } from '../memory';
import { ContextPartKeys } from '../systemParts';
import { readMemoryReader } from '../chat/state';
import { canonicalJson } from './canonical';

/** One source state; `value` null means the source is switched off. */
export type ContextEntry = IContextEntry;

export interface TurnContextAgent extends ContextAgent, ToolPlanAgent {
  id?: string;
  name?: string | null;
  provider?: string;
  endpoint?: string | null;
  model?: string | null;
  model_parameters?: { model?: string | null; promptCache?: unknown } | null;
  instructions?: string | null;
  artifacts?: string;
  tools?: unknown[];
  edges?: readonly (Record<string, unknown> | null | undefined)[];
  subagents?: unknown;
  subagentAgentConfigs?: ReadonlyMap<
    string,
    { id?: string; name?: string | null; description?: string | null }
  >;
  memoryToolsRegistered?: boolean;
  memory_access?: MemoryAccess | null;
}

/** What the sources read, sampled once when the user sends the message. */
export interface SendSnapshot {
  agent: TurnContextAgent;
  /** Formatted memory the agent may see; undefined while memory is unavailable. */
  memory?: string;
  /** Tool groups sampled for this turn; undefined when tool groups are inactive. */
  toolGroups?: LiveToolGroups;
  projectId?: string;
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
  /**
   * What a value tells of that a person can lose or remove (`findGone`). Omitted where the text
   * is LibreChat's own.
   */
  items?: (value: string, key: string) => readonly string[];
  /** With `message`: a value the model still reads in an earlier message is not told again. */
  once?: boolean;
  /** Preserve the order `collect` emitted keys in rather than sorting by key name. */
  keepOrder?: boolean;
  /** A change in this source breaks the cached prefix and re-anchors the segment instead of emitting an update. */
  resets?: boolean;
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
  /**
   * The update line(s); `previous` is what the model knew before, null when nothing.
   * `wasKnown`: the key had a value earlier in the segment (anchored or announced).
   */
  renderUpdate: (
    key: string,
    value: string | null,
    previous: string | null,
    agent: TurnContextAgent,
    wasKnown?: boolean,
    /** The last value the segment had for the key before it was switched off, if any. */
    lastSeen?: string | null,
    /** Anchored membership, serialized anchor value, or global anchored tool-name set. */
    anchored?: boolean | string | ReadonlySet<string> | null,
  ) => string;
}

/** The request fields a send-time snapshot reads. */
export interface SnapshotRequest {
  chatProjectContext?: { projectId: string } | null;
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
  toolGroups,
}: {
  agent: TurnContextAgent;
  req: SnapshotRequest;
  memories?: { withKeys?: string; withoutKeys?: string } | null;
  toolGroups?: LiveToolGroups;
}): SendSnapshot {
  const extracts = isMemoryAgentEnabled(req.config?.memory);
  const access = getMemoryAccess(agent, { first: true, extracts, reader: readMemoryReader(req) });
  const edits = access === 'edit';
  return {
    agent,
    memory:
      memories != null && access !== 'none'
        ? formatMemoryContext(edits ? memories.withKeys : memories.withoutKeys, {
            announceEmpty: edits || extracts,
          })
        : undefined,
    toolGroups,
    projectId: req.chatProjectContext?.projectId,
  };
}

/** Key prefix of the source of what the provider bills as one prompt prefix: model, agent setup, provider tools. */
export const SEGMENT_KEY_PREFIX = 'segment:';

/** Key prefix of the files whose whole text the model is told. */
export const FILE_KEY_PREFIX: string = `${ContextPartKeys.rag}:`;

/** System prompt parts the anchor owns for an agent whose context is ledgered. */
export const LEDGER_PART_KEYS: readonly string[] = [
  ContextPartKeys.memoryGuard,
  ContextPartKeys.artifacts,
  ContextPartKeys.visuals,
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

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Tools the provider runs itself, given as plain objects (`{ type: 'web_search' }`), not instances. */
const isProviderTool = (tool: unknown) =>
  tool != null &&
  typeof tool === 'object' &&
  typeof (tool as { invoke?: unknown }).invoke !== 'function';

/**
 * The parts of a request a turn cannot change without breaking its prefix:
 * the model, the agent's own setup (instructions, subagents, handoffs) and the
 * provider tools, which the dispatcher cannot reach.
 */
function collectSegmentProfile({ agent, toolGroups }: SendSnapshot): Array<[string, string]> {
  const key = (name: string) => `${SEGMENT_KEY_PREFIX}${name}`;
  const entries: Array<[string, string]> = [
    [
      key('agent'),
      digest([
        agent.instructions ?? '',
        agent.edges ?? null,
        agent.subagents ?? null,
        agent.subagents != null ? (agent.name ?? null) : null,
        Array.from(agent.subagentAgentConfigs?.values() ?? [], ({ id, name, description }) => [
          id,
          name,
          description,
        ]),
      ]),
    ],
    [key('provider_tools'), canonicalJson((agent.tools ?? []).filter(isProviderTool))],
  ];
  /** A start made without its tool groups: the next turn that can read them makes it anew. */
  if (toolGroups == null) {
    entries.push([key('tools_unread'), 'true']);
  }
  if (agent.provider != null) {
    const model = agent.model_parameters?.model ?? agent.model ?? null;
    entries.unshift([
      key('model'),
      JSON.stringify([agent.provider, agent.endpoint ?? null, model]),
    ]);
  }
  return entries;
}

/**
 * Tool groups as a ledger source. The anchor binds a group's tools from its
 * stored schemas; a group added later is announced and reached through the
 * dispatcher, and one switched off stays bound but refuses calls. A schema that
 * changes server-side is announced with the new schema when the user next sends
 * a message; `tools` itself changes only with the next anchor.
 */
const toolGroupSource: ContextSource = {
  key: TOOL_GROUP_PREFIX,
  kind: 'state',
  keepOrder: true,
  collect: ({ toolGroups }) =>
    [...(toolGroups?.groups ?? [])].map(([key, { value }]): [string, string] => [key, value]),
  items: (value, key) => listRemovableTools(key, value),
  renderAnchor: () => '',
  renderUpdate: renderToolGroupUpdate,
};

const VISUALS_ON = 'on';

/** A text stored with what it comes from: its project, or the files it was found in. */
export const storeOwned = (text: string, owners?: readonly string[]): string =>
  JSON.stringify({ owners, text });

const ownedSchema = z.object({ owners: z.array(z.string()).optional(), text: z.string() }).strict();

/**
 * Without known owners only the same text counts as the same. An earlier version stored the bare
 * text, which can be JSON of its own.
 */
export function readOwned(value: string): { owners: readonly string[]; text: string } {
  try {
    return { owners: [value], ...ownedSchema.parse(JSON.parse(value)) };
  } catch {
    return { owners: [value], text: value };
  }
}

const isTemporal = (key: string) => runtimeName(key) === AGENT_TEMPORAL_INSTRUCTIONS_KEY;

/** The texts that list files by name. Images are listed by id, and only those of one request. */
const FILE_LISTS = new Set(
  [Tools.execute_code, Tools.file_search].map((name) => `${ContextPartKeys.runtimePrefix}${name}`),
);
/** One file, without the state of its preview. */
const LISTED_FILE = /^\t- .+?(?= \(preview |$)/gm;

/** Registry order is the order of lines in an update and of parts in a new anchor. */
const SOURCES: ContextSource[] = [
  toolGroupSource,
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
    key: ContextPartKeys.visuals,
    kind: 'state',
    /** Stored as a mark, as the text is long and mostly the same. With visuals that the agent draws
     *  itself it depends on their limits, and is stored as it is. */
    collect: ({ agent }) => {
      const text = agent.contextParts?.[ContextPartKeys.visuals];
      return text ? [[ContextPartKeys.visuals, text === visualsPrompt ? VISUALS_ON : text]] : [];
    },
    renderAnchor: (_key, value) => (value === VISUALS_ON ? visualsPrompt : value),
    renderUpdate: describeText(() => 'Instructions for visuals'),
  },
  {
    key: ContextPartKeys.skills,
    kind: 'state',
    /** By name: a new description is a change. */
    items: (catalog) => catalog.match(/^- [^:\n]+/gm) ?? [],
    collect: contributedPart(ContextPartKeys.skills),
    renderAnchor: identity,
    renderUpdate: describeText(() => 'Skills catalog'),
  },
  {
    key: ContextPartKeys.project,
    kind: 'state',
    items: (value) => readOwned(value).owners,
    collect: ({ agent, projectId }) => {
      const text = agent.contextParts?.[ContextPartKeys.project];
      const owners = projectId ? [projectId] : undefined;
      return text ? [[ContextPartKeys.project, storeOwned(text, owners)]] : [];
    },
    renderAnchor: (_key, value) => readOwned(value).text,
    renderUpdate: describeText(() => 'Project guidance'),
  },
  {
    key: ContextPartKeys.runtimePrefix,
    kind: 'state',
    items: (value, key) =>
      isTemporal(key) ? [key] : (FILE_LISTS.has(key) && value.match(LISTED_FILE)) || [],
    collect: ({ agent }) =>
      Object.entries(agent.dynamicToolContextMap ?? {}).flatMap(
        ([name, text]): Array<[string, string]> =>
          typeof text === 'string' && text !== '' && name !== QUEUED_CODE_FILES_CONTEXT_KEY
            ? [[`${ContextPartKeys.runtimePrefix}${name}`, text]]
            : [],
      ),
    renderAnchor: identity,
    renderUpdate: describeText((key) =>
      isTemporal(key)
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
    renderUpdate: (_key, value) => (value ? readOwned(value).text : ''),
  },
  {
    /** No anchor holds it, so it stays with its message also where the prompt starts over. */
    key: FILE_KEY_PREFIX,
    kind: 'message',
    once: true,
    keepOrder: true,
    /** The plan adds them, as with passages. */
    collect: () => [],
    renderUpdate: (_key, value, previous) =>
      previous == null || previous === value
        ? (value ?? '')
        : `This replaces the earlier text of the same file:\n${value}`,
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
  {
    key: SEGMENT_KEY_PREFIX,
    kind: 'state',
    keepOrder: true,
    resets: true,
    /** What one agent was given is not for another, also when an answer is made again. */
    items: (value, key) => (key === `${SEGMENT_KEY_PREFIX}agent` ? [value] : []),
    collect: collectSegmentProfile,
    renderAnchor: () => '',
    renderUpdate: () => '',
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

/** Registry order; keys of one prefix source by name unless the source keeps their order. */
export function compareContextKeys(a: string, b: string): number {
  const rank = findSourceIndex(a) - findSourceIndex(b);
  if (rank !== 0 || a === b || SOURCES[findSourceIndex(a)]?.keepOrder === true) {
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

/** Keys of the states in `told` that tell of something which is not there any more. */
export function findGone(
  told: readonly ContextEntry[],
  live: ReadonlyMap<string, string>,
): Set<string> {
  const isGone = ({ key, value }: ContextEntry) => {
    const now = live.get(key);
    if (value === now || (now == null && isToolGroupKey(key))) {
      return false;
    }
    const items = (text?: string | null) =>
      text != null ? (findContextSource(key)?.items?.(text, key) ?? []) : [];
    const left = new Set(items(now));
    return items(value).some((item) => !left.has(item));
  };
  return new Set(told.filter(isGone).map(({ key }) => key));
}

/** System prompt text of an anchored value; empty for sources the anchor states elsewhere. */
export function renderAnchorText(key: string, value: string, agent: TurnContextAgent): string {
  const source = findContextSource(key);
  if (source == null) {
    return '';
  }
  return source.renderAnchor?.(key, value, agent) ?? '';
}

/**
 * Keys of `told` whose text reaches the model nowhere: `withhold` sources that are off now, and
 * the tools of hidden servers. Groups that could not be read may be hidden, so none is told.
 */
export function getWithheldKeys(
  live: ReadonlyMap<string, string>,
  told: readonly ContextEntry[],
  toolGroups: LiveToolGroups | undefined,
): Set<string> {
  const keys = told.map(({ key }) => key);
  const withheld = new Set(
    toolGroups
      ? findHiddenGroups(told, toolGroups)
      : keys.filter((key) => key.startsWith(TOOL_GROUP_PREFIX)),
  );
  const candidates = [...SOURCES.map(({ key }) => key), ...keys];
  for (const key of candidates) {
    if (findContextSource(key)?.whenOff === 'withhold' && !live.has(key)) {
      withheld.add(key);
    }
  }
  return withheld;
}
