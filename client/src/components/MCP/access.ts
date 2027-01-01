import { offeredItems } from 'librechat-data-provider';
import type { ConfirmRunGrant, RunGrantView, ToolEffect } from 'librechat-data-provider';

type Known = Pick<RunGrantView['tools'], 'effects'>;

const HOUR_MS = 3_600_000;
/** The agent's own tools that change nothing. Every other built-in tool may do anything. */
const READING = new Set(['web_search', 'file_search', 'ask_user_question']);

/** What a tool is said to do. Nothing said means it may change, send and delete. */
export const effectOf = (tool: string, { effects }: Known): ToolEffect | undefined =>
  effects?.[tool] ?? (READING.has(tool) ? 'reads' : undefined);

export const readingTools = (tools: readonly string[], known: Known): string[] =>
  tools.filter((tool) => effectOf(tool, known) === 'reads');

/** The tools a grant in force allows that are still on offer. */
function heldTools({ state, everything, tools }: RunGrantView): string[] {
  if (state !== 'active') return [];
  if (everything) return tools.offered;
  const allowed = new Set(tools.kept ?? tools.allowed);
  return tools.offered.filter((tool) => allowed.has(tool));
}

export interface Asked {
  /** What the agent has already. */
  held: string[];
  /** What it asks for besides, and could be given. */
  missing: string[];
  /** What it asks for and is not on offer. */
  absent: string[];
}

export function readAsked(view: RunGrantView | undefined, needs: readonly string[] = []): Asked {
  if (!view) return { held: [], missing: [], absent: [] };
  const asked = offeredItems(needs, view.tools.offered);
  const held = heldTools(view);
  const has = new Set(held);
  const open = new Set(view.tools.offered);
  return {
    held,
    missing: asked.filter((tool) => open.has(tool) && !has.has(tool)),
    absent: asked.filter((tool) => !open.has(tool)),
  };
}

export const hoursUntil = (time: string): number =>
  Math.ceil((Date.parse(time) - Date.now()) / HOUR_MS);

/**
 * How long new access lasts: as long as it is wanted and the server allows, and never shorter
 * than the access it replaces.
 */
export function accessHours(view: RunGrantView, wanted: number): number {
  const left =
    view.state === 'active' && view.expiresAtMs != null
      ? Math.ceil((view.expiresAtMs - Date.now()) / HOUR_MS)
      : 0;
  return Math.min(Math.max(1, wanted, left), view.offer?.maxLifetimeHours ?? Infinity);
}

export const accessEnd = (view: RunGrantView, wanted: number): number =>
  Date.now() + accessHours(view, wanted) * HOUR_MS;

/** An end as the chat says it: to the minute. */
export const accessTime = (at: number): string =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A confirmation of exactly these tools, or nothing where none can be given. */
export function accessRequest(
  view: RunGrantView,
  tools: string[],
  wanted: number,
): ConfirmRunGrant | undefined {
  if (!view.offer || tools.length === 0) return undefined;
  const { digest, workspaceDigest } = view.offer;
  return {
    offerDigest: digest,
    ...(workspaceDigest && { workspaceDigest }),
    expectedRevision: view.revision,
    lifetimeHours: accessHours(view, wanted),
    allow: {},
    tools,
  };
}
