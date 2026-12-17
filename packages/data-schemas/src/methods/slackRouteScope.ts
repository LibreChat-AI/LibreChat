import type { SlackRouteRecord } from '~/models/slackRoute';
import { createSlackRouteModel } from '~/models/slackRoute';

/** The route that messages follow. A new one counts once it is checked, its predecessor until then. */
export function liveRoute(route: SlackRouteRecord): SlackRouteRecord | null {
  if (!route.unchecked) return route;
  return route.replaced ? { ...route, ...route.replaced } : null;
}

/**
 * Takes back a route that is still not checked. Null when it replaced none, or when its assignment
 * finished meanwhile.
 */
export async function restoreRoute(
  mongoose: typeof import('mongoose'),
  route: SlackRouteRecord,
): Promise<SlackRouteRecord | null> {
  const { workspaceId, externalChannelId, revision, replaced } = route;
  if (!replaced || replaced.revision === revision) return null;
  const restored = await createSlackRouteModel(mongoose).updateOne(
    { workspaceId, externalChannelId: externalChannelId ?? null, revision, unchecked: true },
    { $set: { channelId: replaced.channelId, revision: replaced.revision } },
  );
  return restored.matchedCount ? { ...route, ...replaced } : null;
}
