import { useCallback, useMemo, useState } from 'react';
import type { TArtifactLive } from 'librechat-data-provider';
import type { AnswerCall, Desk } from '../live/desk';
import type { LiveMember } from './slots';
import { createDesk } from '../live/desk';

/** An artifact on the screen that reads live data: the page itself, or one inside it. */
export interface Member extends LiveMember {
  key: string;
  desk: Desk;
  isInside: boolean;
}

interface Page {
  artifactId: string;
  /** Not known before the page has an address. */
  version?: number;
  title: string;
  live?: TArtifactLive;
}

const keyOf = ({ artifactId, version }: Pick<LiveMember, 'artifactId' | 'version'>): string =>
  `${artifactId}:${version}`;

/**
 * Everything on a page that reads live data. An artifact is in it once, however often the page
 * shows it, and stays for as long as the page does: what the person has answered holds until then.
 */
export default function useMembers({ artifactId, version, title, live }: Page): {
  members: Member[];
  /** Left out for a page that is not live: nothing inside it is then. */
  serve?: (found: LiveMember) => AnswerCall;
  /** Answers the page itself, if it has calls. */
  take?: AnswerCall;
} {
  const page = useMemo(() => {
    if (!live || version === undefined) {
      return undefined;
    }
    const own = Object.keys(live.calls).length > 0 ? createDesk() : undefined;
    const desks = new Map<string, Desk>();
    if (own) {
      desks.set(keyOf({ artifactId, version }), own);
    }
    return { own, desks };
  }, [artifactId, version, live]);
  const [found, setFound] = useState<{ page: typeof page; list: Member[] }>();

  const serve = useCallback(
    (member: LiveMember): AnswerCall => {
      const key = keyOf(member);
      const known = page?.desks.get(key);
      if (known) {
        return known.take;
      }
      const desk = createDesk();
      page?.desks.set(key, desk);
      setFound((before) => ({
        page,
        list: [
          ...(before && before.page === page ? before.list : []),
          { ...member, key, desk, isInside: true },
        ],
      }));
      return desk.take;
    },
    [page],
  );
  const members = useMemo(() => {
    const inside = page && found?.page === page ? found.list : [];
    if (!page?.own || !live || version === undefined) {
      return inside;
    }
    const key = keyOf({ artifactId, version });
    return [{ artifactId, version, title, live, key, desk: page.own, isInside: false }, ...inside];
  }, [page, found, artifactId, version, title, live]);
  return { members, take: page?.own?.take, ...(page && { serve }) };
}
