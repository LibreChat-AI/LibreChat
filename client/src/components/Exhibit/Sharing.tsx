import { useContext } from 'react';
import type { TArtifactKind } from 'librechat-data-provider';
import { RecordSharingContext } from '~/components/Sharing/container';
import { useArtifactLiveQuery } from '~/data-provider/Exhibits';
import { useGetStartupConfig } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';
import PublicLink from './public/Section';
import reveal from './live/reveal';
import Names from './Names';

/** What the page of the newest version can read, for the person who gives it to others. */
function Reads({ artifactId }: { artifactId: string }) {
  const localize = useLocalize();
  const { data: live, isError } = useArtifactLiveQuery(artifactId);
  const calls = Object.entries(live?.calls ?? {});
  return (
    <div className="text-text-secondary text-sm">
      <p>{localize('com_ui_exhibit_share_live')}</p>
      {isError && <p role="alert">{localize('com_ui_exhibit_share_live_error')}</p>}
      {calls.length > 0 && (
        <ul className="mt-1 list-disc ps-5">
          {calls.map(([name, { server, tool }]) => (
            <li key={name} className="wrap-anywhere">
              <bdi className="text-text-primary">{reveal(tool)}</bdi> (<bdi>{reveal(server)}</bdi>)
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What the share dialog of an artifact says and offers beyond people and groups. */
export default function Sharing({
  kind,
  shown,
  isLive,
  artifactId,
  hidesNames,
}: {
  kind: TArtifactKind;
  shown: number;
  isLive?: boolean;
  artifactId: string;
  /** Notes on it are shown without names. */
  hidesNames?: boolean;
}) {
  const localize = useLocalize();
  const { data: startup } = useGetStartupConfig();
  const hasRecords = useContext(RecordSharingContext);
  const readsLive = Boolean(!hasRecords && isLive && startup?.exhibitsLive);
  return (
    <>
      {startup?.exhibitsNotes && <Names artifactId={artifactId} isNamed={!hidesNames} />}
      <p className="text-text-secondary text-sm">{localize('com_ui_exhibit_share_copies')}</p>
      {hasRecords && (
        <p className="text-text-secondary text-sm">{localize('com_ui_exhibit_share_records')}</p>
      )}
      {readsLive && <Reads artifactId={artifactId} />}
      <PublicLink artifactId={artifactId} kind={kind} shown={shown} isLive={readsLive} />
    </>
  );
}
