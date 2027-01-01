import type { TCustomVisuals } from 'librechat-data-provider';
import { useGetStartupConfig, useSharedViewConfig } from '~/data-provider';
import { useShareContext } from '~/Providers';

/** The page and the limits for visuals that a model draws itself, while the server allows them to
 *  whoever looks at this chat. */
export default function useCustomVisuals(): TCustomVisuals | undefined {
  const { isSharedConvo, shareId, projectId } = useShareContext();
  const isShared = isSharedConvo === true;
  const { data: own } = useGetStartupConfig({ enabled: !isShared });
  const { data: shared } = useSharedViewConfig({ shareId, projectId }, isShared);
  return (isShared ? shared : own)?.customVisuals;
}
