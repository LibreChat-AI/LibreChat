import { useCallback, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Artifact } from '~/common';

export interface UndockedArtifactsTarget {
  /** The popup hosting the pane. */
  window: Window;
  /** Its portal container, prepared before the pane is handed over. */
  root: HTMLElement;
}

/**
 * Where the artifacts pane currently lives, or `null` while it is docked in
 * the side panel.
 *
 * The prepared container travels with the window so the host can portal into
 * it on its first render: the pane's Recoil-backed registry only survives the
 * move if the new instance mounts in the same commit the docked one unmounts.
 * Clearing this atom is the single instruction to come home.
 */
export const undockedArtifacts = atom<UndockedArtifactsTarget | null>(null);

export const artifactsUndocked = atom((get) => get(undockedArtifacts) != null);

/**
 * Which tab the pane is showing. The pane is a new instance in every host, so
 * a user who undocks while reading code has to arrive in the window on the
 * code tab — with the text they were typing — rather than back on the preview.
 */
export const artifactsActiveTab = atom<string>('preview');

/**
 * The artifact the pane last opened, which is what makes the tab reset above
 * mean "a different artifact" rather than "a new pane instance". Changing host
 * remounts the pane, so an instance-local ref would read the artifact already
 * on screen as freshly opened and send the user back to the preview — losing
 * the tab this atom exists to carry.
 */
export const artifactsOpenedArtifactId = atom<string | null>(null);

/**
 * Set when the user moves the pane from its own toolbar, either way. That
 * button goes away with the toolbar it lived in, so the pane that takes over
 * has to pick focus up again — a keyboard user would otherwise land on the
 * document of whichever window they were sent to.
 */
export const artifactsPaneFocusRequest = atom(false);

/**
 * The main pane's reply that is generating, or last generated, in the conversation on screen,
 * and the number of the run that produced it. An artifact the model writes in that reply opens
 * the pane, as a tool's file does, when it completes during that run. The record outlives the
 * run because a card can mount after the stream has ended: a fast or unstreamed reply arrives
 * whole, and the card never sees it generating.
 */
export const artifactsLiveReply = atom<{ run: number; messageId: string | null }>({
  run: 0,
  messageId: null,
});

type ToolArtifactClaimSetter = (
  next: string | null | ((prev: string | null) => string | null),
) => void;

/**
 * Per-key claim map backing both message-scoped display claims and global
 * tie-break claims for tool artifact cards. Keys are deleted when released to
 * `null` so claims never accumulate across a session.
 */
export const toolArtifactClaimsAtom = atom<Record<string, string>>({});

/**
 * Jotai-backed host implementation for `MessagePartsHost.useToolArtifactClaim`.
 * Subscribes only to `key`'s slice so claims for unrelated artifacts do not
 * re-render this card.
 */
export function useAppToolArtifactClaim(key: string): [string | null, ToolArtifactClaimSetter] {
  const sliceAtom = useMemo(() => atom((get) => get(toolArtifactClaimsAtom)[key] ?? null), [key]);
  const claim = useAtomValue(sliceAtom);
  const setClaims = useSetAtom(toolArtifactClaimsAtom);
  const setClaim = useCallback<ToolArtifactClaimSetter>(
    (next) => {
      setClaims((prev) => {
        const current = prev[key] ?? null;
        const resolved = typeof next === 'function' ? next(current) : next;
        if (resolved === current) {
          return prev;
        }
        if (resolved == null) {
          if (!(key in prev)) {
            return prev;
          }
          const updated = { ...prev };
          delete updated[key];
          return updated;
        }
        return { ...prev, [key]: resolved };
      });
    },
    [key, setClaims],
  );
  return [claim, setClaim];
}

/**
 * Per-file-identity "newest version seen" map for tool-diagram artifacts.
 * Every mounted `ToolMermaidArtifact` offers its own artifact here on mount
 * (and re-offers if a conversation reset clears the map), keeping whichever
 * entry has the larger `lastUpdateTime`. On a timestamp tie, only the global
 * latest-mount claim holder replaces the entry, matching `ToolArtifactCard`
 * so remounts and later messages update cleanly while siblings do not
 * ping-pong. Stored as a single map atom so `useArtifactsRegistryLifetime`
 * can reset it on conversation switch or host unmount.
 */
export const newestToolArtifactsAtom = atom<Record<string, Artifact>>({});

/**
 * Shared by `ToolArtifactCard`'s self-heal registration and
 * `ToolMermaidArtifact`/`Mermaid`'s newest-version handling so both apply the
 * same "is `candidate` strictly newer than `other`" rule.
 */
export function isStrictlyNewer(
  candidate: Pick<Artifact, 'lastUpdateTime'>,
  other: Pick<Artifact, 'lastUpdateTime'> | null | undefined,
): boolean {
  return other != null && candidate.lastUpdateTime > other.lastUpdateTime;
}
