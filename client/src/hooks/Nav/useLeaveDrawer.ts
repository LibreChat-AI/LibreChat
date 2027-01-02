import { useCallback } from 'react';
import useDrawerViewport from './useDrawerViewport';
import useSidebarToggle from './useSidebarToggle';

/**
 * Selecting a conversation is the most common close path: it must take
 * the animated route or the drawer stalls on the new conversation's
 * commit before it starts sliding. `afterSlide` carries that navigation:
 * run synchronously it would flush the conversation switch in the tap's
 * task and stall the slide anyway; deferred, it lands mid-slide. Desktop
 * runs it immediately (nothing slides).
 */
export default function useLeaveDrawer(): (afterSlide?: () => void) => void {
  const isSmallScreen = useDrawerViewport();
  const { setSidebarOpen } = useSidebarToggle();
  return useCallback(
    (afterSlide?: () => void) => {
      if (isSmallScreen) {
        setSidebarOpen(false, afterSlide);
        return;
      }
      afterSlide?.();
    },
    [isSmallScreen, setSidebarOpen],
  );
}
