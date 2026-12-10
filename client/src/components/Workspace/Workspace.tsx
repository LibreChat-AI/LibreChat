import { useAtomValue } from 'jotai';
import { LockKeyhole } from 'lucide-react';
import { Navigate, useParams } from 'react-router-dom';
import { EmptyState, Spinner } from '@librechat/client';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import useUnifiedSidebarLinks from '~/hooks/Nav/useUnifiedSidebarLinks';
import { useGetStartupConfig } from '~/data-provider';
import InsightsLink from '~/routes/InsightsLink';
import { useLocalize } from '~/hooks';
import WorkspaceShell from './Shell';

export default function Workspace() {
  const { section } = useParams();
  const preference = useAtomValue(sidebarPresentationAtom);
  const localize = useLocalize();
  const { data: config, isLoading } = useGetStartupConfig();
  const links = useUnifiedSidebarLinks();
  const link = links.find((candidate) => candidate.id === section && candidate.Component);
  if (isLoading) {
    return (
      <div role="status">
        <Spinner />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }
  if (
    resolveSidebarPresentation(preference, config?.interface?.sidebarPresentation) !== 'workspace'
  ) {
    /** Insights opens its panel over a new chat rather than dropping the address. */
    return section === 'insights' ? <InsightsLink /> : <Navigate to="/c/new" replace />;
  }
  const Component = link?.Component;
  return (
    <WorkspaceShell
      section={section}
      title={link ? localize(link.title) : null}
      bar={link?.bar !== false}
    >
      {Component ? (
        <Component />
      ) : (
        <EmptyState icon={LockKeyhole} description={localize('com_ui_no_read_access')} />
      )}
    </WorkspaceShell>
  );
}
