/** What the agents list keeps in the address: its search, its tab, its filters and its order. */
const LIST_PARAMS = ['q', 'show', 'category', 'ability', 'sort'];

/** The address of an agent, or of the list without one. The list's own choices stay in it, so the
 *  way back leads to the same list; whatever else was there belonged to the page before. */
export const withAgent =
  (id?: string) =>
  (previous: URLSearchParams): URLSearchParams => {
    const next = new URLSearchParams();
    if (id) {
      next.set('agent', id);
    }
    LIST_PARAMS.forEach((key) => {
      const value = previous.get(key);
      if (value) {
        next.set(key, value);
      }
    });
    return next;
  };
