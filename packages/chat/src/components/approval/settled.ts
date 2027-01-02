import { useLayoutEffect, useState } from 'react';

/** How long the card of a new request is up before one press may decide it. */
const SETTLE_MS = 600;

/** When each request was first shown. Kept outside the card, which is drawn anew when it moves or
 *  is closed and opened: that is not a new request. */
const shown = new Map<string, number>();

const left = (actionId: string): number => {
  const since = shown.get(actionId);
  return since == null ? SETTLE_MS : SETTLE_MS - (performance.now() - since);
};

/**
 * A card that has just appeared may lie under a click meant for something else. Until it has stood
 * for a moment, the buttons that decide at once are off and look it, so no press is lost unseen.
 */
export default function useSettled(actionId: string): boolean {
  const [settled, settle] = useState(() => (left(actionId) <= 0 ? actionId : null));
  useLayoutEffect(() => {
    if (!shown.has(actionId)) shown.set(actionId, performance.now());
    const wait = left(actionId);
    if (wait <= 0) {
      settle(actionId);
      return undefined;
    }
    const timer = setTimeout(() => settle(actionId), wait);
    return () => clearTimeout(timer);
  }, [actionId]);
  return settled === actionId;
}
