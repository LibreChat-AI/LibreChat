import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { atom, useAtom } from 'jotai';
import type { StoredContentPart } from 'librechat-data-provider';
import type { PrimitiveAtom } from 'jotai';
import type { Context } from 'react';
import type { ReasoningDisclosures, ToolDisclosures } from './memory';
import type { ToolContentQuery } from '../host';
import { useMessagePartsHost } from '../host';
import { ReplyContext } from './memory';

export const RecoveredContext: Context<ReadonlySet<string>> = createContext<ReadonlySet<string>>(
  new Set(),
);

/** The reader opened or closed something a reply folds away. `key` is the tool card's
 *  {@link ToolDisclosureKeyContext}, and `parts` what a group's header stands for. */
export type Disclosure =
  | { kind: 'reasoning'; open: boolean }
  | { kind: 'tool'; open: boolean; key?: string }
  | { kind: 'group'; open: boolean; parts: readonly (StoredContentPart | undefined)[] };

/** Told of each disclosure in the message below it. `null` where nobody listens. */
export const DisclosureReportContext: Context<((disclosure: Disclosure) => void) | null> =
  createContext<((disclosure: Disclosure) => void) | null>(null);

export type { ReasoningDisclosures, ToolDisclosures };

/** Owned by one message, above the layouts that can move its reasoning. */
export const ReasoningDisclosureContext: Context<ReasoningDisclosures | null> =
  createContext<ReasoningDisclosures | null>(null);

export function reasoningDisclosure(
  disclosures: ReasoningDisclosures,
  key: number | string,
): PrimitiveAtom<boolean | undefined> {
  let disclosure = disclosures.get(key);
  if (disclosure == null) {
    disclosure = atom<boolean | undefined>(undefined);
    disclosures.set(key, disclosure);
  }
  return disclosure;
}

export function useReasoningDisclosure(index: number): PrimitiveAtom<boolean | undefined> {
  const disclosures = useContext(ReasoningDisclosureContext);
  const key = useContext(ReplyContext)?.keyAt(index) ?? index;
  return useMemo(
    () =>
      disclosures == null
        ? atom<boolean | undefined>(undefined)
        : reasoningDisclosure(disclosures, key),
    [disclosures, key],
  );
}

/** A reasoning part's disclosure: the reader's choice, else `initial` as it was first drawn. */
export function useReasoningExpansion(
  index: number,
  initial: boolean,
): readonly [boolean, (open: boolean) => void] {
  const report = useContext(DisclosureReportContext);
  const reply = useContext(ReplyContext);
  const [override, setOverride] = useAtom(useReasoningDisclosure(index));
  const [fallback] = useState(initial);
  const setExpanded = useCallback(
    (open: boolean) => {
      setOverride(open);
      reply?.memory.mark(reply.keyAt(index), 'reasoning', open);
      report?.({ kind: 'reasoning', open });
    },
    [setOverride, report, reply, index],
  );
  return [override ?? fallback, setExpanded] as const;
}

/** Panel spacing is genuine feature layout, so it stays here. The chevron
 *  appearance lives in `@librechat/client` as `disclosureChevronVariants`. */
export const toolPanelSpacingClassName = 'mb-2 mt-0';

/** Kept above part keys and activity layouts, for as long as the page remembers the reply. */
export const ToolDisclosureContext: Context<ToolDisclosures | null> =
  createContext<ToolDisclosures | null>(null);
export const ToolDisclosureKeyContext: Context<string | undefined> = createContext<
  string | undefined
>(undefined);

export function useToolDisclosure(): PrimitiveAtom<boolean | undefined> {
  const disclosures = useContext(ToolDisclosureContext);
  const key = useContext(ToolDisclosureKeyContext);
  return useMemo(() => {
    if (disclosures == null || key == null) {
      return atom<boolean | undefined>(undefined);
    }
    let disclosure = disclosures.get(key);
    if (disclosure == null) {
      disclosure = atom<boolean | undefined>(undefined);
      disclosures.set(key, disclosure);
    }
    return disclosure;
  }, [disclosures, key]);
}

/** Set by a tool group or activity phase holding exactly one tool call: its
 *  header is already the summary, so a second collapsed row inside it adds a
 *  click without adding information. `undefined` means no enclosing phase has
 *  decided, so a group falls back to its own call count; a phase's decision
 *  wins over the groups inside it. */
export const SoleToolContext: Context<boolean | undefined> = createContext<boolean | undefined>(
  undefined,
);

/** A generated enclosing title names exactly one call, replacing its settled row. */
export const GeneratedToolLabelContext: Context<boolean> = createContext(false);

/** Set by a tool group for its own rows: true when the group holds exactly one
 *  tool call, whatever the phase around it holds. `SoleToolContext` lets the
 *  phase decide whether a card opens by default; this one decides whether the
 *  card's own row is redundant under the group header it sits beneath. */
export const LoneGroupContext: Context<boolean> = createContext<boolean>(false);

/** Whether a tool card opens by default: the user's "auto-expand tools"
 *  preference, the only call in a group, or a failure in a group. */
export function useToolAutoExpand(failed = false): boolean {
  const autoExpand = useMessagePartsHost().useAutoExpandTools();
  const soleTool = useContext(SoleToolContext);
  return autoExpand || soleTool === true || (soleTool === false && failed);
}

/** Asks the enclosing tool-call part to load its stored content in place of a server preview.
 *  `null` outside a part that holds a preview. */
export const ToolContentRequestContext: Context<(() => void) | null> = createContext<
  (() => void) | null
>(null);

/** True while the enclosing part still shows a server preview, so content actions (copy) would
 *  hand out shortened text. False outside a previewed part. */
export const ToolContentPendingContext: Context<boolean> = createContext(false);

export function useToolContentPending(): boolean {
  return useContext(ToolContentPendingContext);
}

/** Requests the part's full content while `active`: its card is open or its panel is showing. */
export function useToolContentRequest(active: boolean): void {
  const request = useContext(ToolContentRequestContext);
  useEffect(() => {
    if (active) {
      request?.();
    }
  }, [active, request]);
}

/** A tool card's disclosure. The reader's explicit choice lives in the
 *  per-tool atom, so it survives the card remounting when a live batch
 *  regroups. Until they choose, the card follows `useToolAutoExpand` and
 *  closes again if a sole call's group gains a second call. */
export function useToolExpansion(
  canExpand: boolean,
  failed = false,
): readonly [expanded: boolean, setExpanded: (open: boolean) => void, closed: boolean] {
  const autoExpand = useToolAutoExpand(failed);
  const reply = useContext(ReplyContext);
  const report = useContext(DisclosureReportContext);
  const key = useContext(ToolDisclosureKeyContext);
  const [override, setOverride] = useAtom(useToolDisclosure());
  const expanded = override ?? (autoExpand && canExpand);
  useToolContentRequest(expanded);
  const setExpanded = useCallback(
    (open: boolean) => {
      setOverride(open);
      if (key != null) {
        reply?.memory.mark(key, 'tool', open);
      }
      report?.({ kind: 'tool', open, key });
    },
    [setOverride, report, reply, key],
  );
  return [expanded, setExpanded, override === false] as const;
}

export type { ToolContentQuery };

/** Undefined uses normal message access; null keeps a nested transcript view-only. */
export const ToolContentQueryContext: Context<ToolContentQuery | null | undefined> = createContext<
  ToolContentQuery | null | undefined
>(undefined);

/** Resets preview-owned state without remounting the surrounding chat. */
export const ToolContentScopeContext: Context<string | undefined> = createContext<
  string | undefined
>(undefined);
