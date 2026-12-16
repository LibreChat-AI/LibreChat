import { useAtomValue } from 'jotai';
import {
  sidebarPresentationAtom,
  resolveSidebarPresentation,
  resolveConfiguredSidebarPresentation,
} from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';

/**
 * Whether sections are drawn as full pages rather than panels beside the chat: the person's
 * preference, or the deployment's default. The shell owns the preference, so a route host reads
 * it here and hands the answer to the feature it renders.
 */
export default function useWorkspacePresentation(): boolean {
  const preference = useAtomValue(sidebarPresentationAtom);
  const { data: config, isSuccess } = useGetStartupConfig();
  const configured = resolveConfiguredSidebarPresentation(
    config?.interface?.sidebarPresentation,
    isSuccess || config != null,
  );
  return resolveSidebarPresentation(preference, configured) === 'workspace';
}
