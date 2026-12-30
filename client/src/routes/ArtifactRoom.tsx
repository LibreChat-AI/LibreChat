import { useAtomValue } from 'jotai';
import type { ReactNode } from 'react';
import { sidebarSlideAtom } from '~/hooks/Nav/useSidebarSlide';
import { RoomGrowthContext } from '~/components/Exhibit/room';

/** Tells the artifacts beside the sidebar of its slide. Apart from `Root`, which it would render. */
export default function ArtifactRoom({ children }: { children: ReactNode }) {
  const slide = useAtomValue(sidebarSlideAtom);
  return (
    <RoomGrowthContext.Provider value={slide?.growth ?? null}>
      {children}
    </RoomGrowthContext.Provider>
  );
}
