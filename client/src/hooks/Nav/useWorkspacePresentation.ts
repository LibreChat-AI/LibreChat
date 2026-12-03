import { useAtomValue } from 'jotai';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';

/**
 * Whether sections are drawn as full pages rather than panels beside the chat: the person's
 * preference, or the deployment's default. The shell owns the preference, so a route host reads
 * it here and hands the answer to the feature it renders.
 */
export default function useWorkspacePresentation(): boolean {
  const preference = useAtomValue(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();
  return (
    resolveSidebarPresentation(preference, config?.interface?.sidebarPresentation) === 'workspace'
  );
}
