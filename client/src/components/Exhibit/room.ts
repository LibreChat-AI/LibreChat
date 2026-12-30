import { createContext } from 'react';

/**
 * While the place that artifacts have on screen is changing its width by itself: how many times as
 * wide it is at the end as at the start. `null` while nothing moves, and where nothing tells of it.
 */
export const RoomGrowthContext = createContext<number | null>(null);
