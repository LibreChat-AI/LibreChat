import { replace } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';

/**
 * `/` opens a new chat. The redirect runs in a loader, before anything renders. A `<Navigate>`
 * element mounts only once `Root` renders signed in; while the post-login navigation to a lazy
 * destination was still pending, that element fired after it and replaced it.
 * `replace` keeps the redirect a REPLACE, as `<Navigate replace>` was: `/` leaves no history entry,
 * so Back does not loop through it, and an in-app navigation to `/` replaces the previous entry.
 * The route never renders; the empty element and fallback only keep the router from warning.
 */
const landingRoute: RouteObject = {
  index: true,
  loader: () => replace('/c/new'),
  element: null,
  HydrateFallback: () => null,
};

export default landingRoute;
