import type { TArtifactVersionRef } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useArtifactQuery, useManagedArtifactQuery } from '~/data-provider/Exhibits';
import useDocumentTitle from '~/hooks/useDocumentTitle';
import useLocalize from '~/hooks/useLocalize';
import { useDraft } from './edit/drafts';
import Managed from './library/Managed';
import Notice from './Notice';
import Panel from './Panel';

export interface PageProps {
  artifactId: string;
  version: TArtifactVersionRef;
  /** Who is signed in. The most common reason for a link not to work is the wrong account. */
  userName: string;
  onShow: (version: number) => void;
  /** Begins a chat with this text in the composer. The person reads it and sends it, or not. */
  onAsk: (request: string) => void;
  /** Before the title, such as the way to the sidebar. */
  lead?: ReactNode;
  /** See `Panel`. */
  fileLimit?: number;
  /** See `Panel`. */
  canMark?: boolean;
  /** See `Panel`. */
  canNote?: boolean;
}

/**
 * An artifact on a page of its own, for people who are signed in. One text for every reason that
 * there is nothing to see: telling them apart would say which artifacts exist.
 */
export default function Page({
  artifactId,
  version,
  userName,
  onShow,
  onAsk,
  lead,
  fileLimit,
  canMark,
  canNote,
}: PageProps) {
  const localize = useLocalize();
  const { data: known } = useArtifactQuery(artifactId);
  const title = localize('com_ui_exhibit');
  /** A refused address says so here too. */
  const isGone = known === null;
  /** Only asked for then. Everyone but a manager hears the same again: there is no such artifact. */
  const { data: managed } = useManagedArtifactQuery(artifactId, isGone);
  /** Edits that are not saved are kept on screen by the panel, which the other view would replace. */
  const isUnsaved = useDraft(artifactId).changed.length > 0;
  useDocumentTitle(known?.title ?? managed?.artifact.title ?? title);
  if (isGone && managed && !isUnsaved) {
    return <Managed artifact={managed.artifact} owner={managed.owner} lead={lead} />;
  }
  return (
    <Panel
      lead={lead}
      fileLimit={fileLimit}
      canMark={canMark}
      canNote={canNote}
      title={title}
      version={version}
      artifactId={artifactId}
      onShow={onShow}
      /** A new chat has not heard of the artifact, so its agent is told which one is meant. */
      onAsk={(request) => onAsk(`${request} (${artifactId})`)}
      onRequest={(name) =>
        onAsk(localize('com_ui_exhibit_change_request', { 0: name, 1: artifactId }))
      }
      absent={<Notice reason="gone" info={localize('com_ui_exhibit_absent', { 0: userName })} />}
    />
  );
}
