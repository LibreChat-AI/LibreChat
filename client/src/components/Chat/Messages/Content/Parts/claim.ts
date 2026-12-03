import { useCallback, useId, useLayoutEffect, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { Artifact } from '~/common';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';

interface ToolArtifactClaim {
  /** False only while another mounted instance holds this display key. */
  isMyClaim: boolean;
  /**
   * This instance's stable claim key. `ToolArtifactCard` reuses it to also
   * claim the id-only (message-independent) `toolArtifactClaim(id)` atom for
   * its registration tie-break, so that claim and this hook's display claim
   * never fight over the same atom entry in the no-message fallback, where
   * both keys collapse to the bare `id`.
   */
  claimKey: string;
}

/**
 * Scopes a tool artifact's chat-row dedup to the message that mounts it, so
 * the same file shows one card per message while collapsing repeat mounts
 * within a single message to one. Falls back to the bare file id when no
 * message is known so callers without `MessageContext` keep global dedup.
 *
 * Shared by `ToolArtifactCard` and `ToolMermaidArtifact` so the same file
 * dedups identically whether it renders as a panel card or an inline diagram.
 */
export default function useToolArtifactClaim(id: string): ToolArtifactClaim {
  const claimKey = useId();
  const { useMessage, useToolArtifactClaim: useClaimState } = useMessagePartsHost();
  const { messageId } = useMessage();
  const displayKey = messageId ? `${messageId}::${id}` : id;
  const [claim, setClaim] = useClaimState(displayKey);

  useLayoutEffect(() => {
    // Always (re)claim on mount: a later card for the same key displaces an
    // earlier one so the row migrates to the most recent mention.
    setClaim(claimKey);
    return () => {
      // Only release when the claim is still ours; if a sibling already took
      // over we must not clobber its claim.
      setClaim((prev) => (prev === claimKey ? null : prev));
    };
  }, [claimKey, setClaim]);

  return { isMyClaim: claim == null || claim === claimKey, claimKey };
}

/**
 * Per-file-identity "newest version seen" map for tool-diagram artifacts.
 * Every mounted `ToolMermaidArtifact` offers its own artifact here on mount,
 * keeping whichever entry has the larger `lastUpdateTime` (ties keep the
 * current entry so equal-time offers do not drift). Stored as a single map
 * atom so `useArtifactsRegistryLifetime` can reset it on conversation switch
 * or host unmount without leaving stale entries behind across conversations.
 */
export const newestToolArtifactsAtom = atom<Record<string, Artifact>>({});

/**
 * Subscribes only to `id`'s slice of `newestToolArtifactsAtom` and returns an
 * offer callback that upgrades the entry only when the candidate is strictly
 * newer (or no entry exists yet).
 */
export function useNewestToolArtifact(
  id: string,
): [Artifact | null, (candidate: Artifact) => void] {
  const sliceAtom = useMemo(() => atom((get) => get(newestToolArtifactsAtom)[id] ?? null), [id]);
  const newest = useAtomValue(sliceAtom);
  const setMap = useSetAtom(newestToolArtifactsAtom);
  const offer = useCallback(
    (candidate: Artifact) => {
      setMap((prev) => {
        const current = prev[id];
        if (current != null && !isStrictlyNewer(candidate, current)) {
          return prev;
        }
        return { ...prev, [id]: candidate };
      });
    },
    [id, setMap],
  );
  return [newest, offer];
}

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
