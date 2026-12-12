import { LayoutGrid } from 'lucide-react';
import type { PageLinkProps } from './PageLink';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import { useLocalize, useShowMarketplace } from '~/hooks';
import PageLink from './PageLink';

/** Agent Marketplace entry in the sidebar. Self-gated on marketplace
 *  permissions, so a deployment without access is left with no gap. */
export default function AgentMarketplaceButton(props: PageLinkProps) {
  const localize = useLocalize();
  const showAgentMarketplace = useShowMarketplace();

  if (!showAgentMarketplace) {
    return null;
  }

  return (
    <PageLink
      {...props}
      to={MARKETPLACE_PATH}
      icon={LayoutGrid}
      label={localize('com_agents_marketplace')}
      testId="nav-agents-marketplace-button"
    />
  );
}
