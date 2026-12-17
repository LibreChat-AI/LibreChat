import { useCallback } from 'react';
import { useRecoilCallback } from 'recoil';
import { Constants } from 'librechat-data-provider';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import WorkspaceToggle from '~/components/Workspace/Toggle';
import { useAuthContext } from '~/hooks/AuthContext';
import useNewConvo from '~/hooks/useNewConvo';
import Page from '~/components/Exhibit/Page';
import store from '~/store';

/** Anything that is not the number of a version asks for the newest one. */
const VERSION = /^[1-9]\d{0,8}$/;

/** `/a/:artifactId`, with `?v=3` for one version. The app's side of the page of an artifact. */
export default function Artifact() {
  const { artifactId = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const { user } = useAuthContext();
  const isDrawer = useDrawerViewport();
  const navigate = useNavigate();
  const { newConversation } = useNewConvo();
  const asked = search.get('v') ?? '';

  const handOver = useRecoilCallback(
    ({ set }) =>
      (text: string) =>
        set(store.pendingComposerTextByConvoId(Constants.NEW_CONVO), text),
    [],
  );
  const ask = useCallback(
    (request: string) => {
      handOver(request);
      navigate(`/c/${Constants.NEW_CONVO}`);
      newConversation();
    },
    [handOver, navigate, newConversation],
  );
  const show = useCallback(
    /** Versions are looked through, so that going back leaves the page and not each of them. */
    (version: number) => setSearch({ v: String(version) }, { replace: true }),
    [setSearch],
  );

  return (
    <Page
      key={artifactId}
      artifactId={artifactId}
      version={VERSION.test(asked) ? Number(asked) : 'live'}
      userName={user?.name || user?.username || user?.email || ''}
      onShow={show}
      onAsk={ask}
      lead={isDrawer && <WorkspaceToggle />}
    />
  );
}
