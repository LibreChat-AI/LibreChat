import { useCallback } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PublicLinksContext } from '~/components/Exhibit/public/offer';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import WorkspaceToggle from '~/components/Workspace/Toggle';
import useResetNewConvo from '~/hooks/useResetNewConvo';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import Page from '~/components/Exhibit/Page';

/** Anything that is not the number of a version asks for the newest one. */
const VERSION = /^[1-9]\d{0,8}$/;

/** `/a/:artifactId`, with `?v=3` for one version. The app's side of the page of an artifact. */
export default function Artifact() {
  const { artifactId = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const { user } = useAuthContext();
  const { data: config } = useGetStartupConfig();
  const isDrawer = useDrawerViewport();
  const navigate = useNavigate();
  const resetNewConversation = useResetNewConvo();
  const asked = search.get('v') ?? '';

  const ask = useCallback(
    (request: string) => {
      /**
       * As an agent is started from the marketplace: the chat route begins the conversation and
       * puts the text into its composer without sending it. One navigation, so that going back
       * leads here.
       */
      resetNewConversation();
      navigate({ pathname: '/c/new', search: `?${new URLSearchParams({ prompt: request })}` });
    },
    [navigate, resetNewConversation],
  );
  const show = useCallback(
    /** Versions are looked through, so that going back leaves the page and not each of them. */
    (version: number) => setSearch({ v: String(version) }, { replace: true }),
    [setSearch],
  );

  return (
    <PublicLinksContext.Provider value={config?.exhibitsPublicLinks === true}>
      <Page
        key={artifactId}
        artifactId={artifactId}
        version={VERSION.test(asked) ? Number(asked) : 'live'}
        userName={user?.name || user?.username || user?.email || ''}
        onShow={show}
        onAsk={ask}
        fileLimit={config?.exhibitsFileSizeLimit}
        canMark={config?.exhibitsMarkup}
        canNote={config?.exhibitsNotes}
        lead={isDrawer && <WorkspaceToggle />}
      />
    </PublicLinksContext.Provider>
  );
}
