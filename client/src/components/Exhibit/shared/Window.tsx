import { useCallback, useMemo, useState } from 'react';
import { dataService } from 'librechat-data-provider';
import {
  Spinner,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { LibraryArtifact } from '@librechat/chat/react';
import type { Follow } from '../follow';
import useLoadFailure, { canRetryError } from '~/hooks/useLoadFailure';
import { useSharedArtifactQuery } from '~/data-provider/Exhibits';
import LoadError from '~/components/ui/LoadError';
import useLocalize from '~/hooks/useLocalize';
import Frame from '../Frame';

/** A reader's page sends nothing back: what it found out about the artifact is for its people. */
const ignore = (): void => undefined;

function Content({ shareId, artifactId, version, title }: LibraryArtifact & { shareId: string }) {
  const localize = useLocalize();
  const query = useSharedArtifactQuery(shareId, artifactId, version);
  const { data, refetch, isFetching } = query;
  const scope = JSON.stringify([shareId, artifactId, version]);
  const failure = useLoadFailure(query, scope);
  const renew = useCallback(async () => (await refetch()).data?.url, [refetch]);
  const slots = useMemo(
    () => ({ open: (ticket: string) => dataService.openSharedEmbed(shareId, ticket) }),
    [shareId],
  );
  const [isEnded, setEnded] = useState(false);
  const follow = useMemo<Follow>(
    () => ({
      ask: (seen) => dataService.checkSharedArtifact(shareId, artifactId, version, seen),
      onGone: () => setEnded(true),
      onReplaced: () => void refetch(),
    }),
    [shareId, artifactId, version, refetch],
  );

  if (data && !isEnded) {
    return (
      <Frame
        title={title}
        url={data.url}
        expiresAt={Date.parse(data.expiresAt)}
        onRenew={renew}
        onFindings={ignore}
        slots={slots}
        follow={follow}
      />
    );
  }
  if (isEnded || (failure != null && !canRetryError(failure.error))) {
    return (
      <div
        role="status"
        className="text-text-primary flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
      >
        <p className="font-medium">{localize('com_ui_exhibit_shared_gone')}</p>
      </div>
    );
  }
  if (failure != null) {
    return <LoadError title={localize('com_ui_exhibit_public_failed')} failure={failure} />;
  }
  if (isFetching) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner aria-label={localize('com_ui_loading')} />
      </div>
    );
  }
  return (
    <div
      role="status"
      className="text-text-primary flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
    >
      <p className="font-medium">{localize('com_ui_exhibit_shared_gone')}</p>
    </div>
  );
}

/** One artifact of a shared chat, in a window over it, to look at and nothing else. */
export default function Window({
  shareId,
  app,
  artifact,
  onClose,
  onClosed,
}: {
  shareId: string;
  app: string;
  artifact: LibraryArtifact;
  onClose: () => void;
  /** The window is gone and focus has to go somewhere. */
  onClosed: () => void;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open onOpenChange={(open) => !open && onClose()}>
      <OGDialogContent
        className="flex h-[90dvh] max-h-[90dvh] w-[95vw] max-w-7xl flex-col gap-0 overflow-hidden"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        <div className="border-border-light shrink-0 border-b">
          <OGDialogHeader className="pe-8 pb-3 text-start">
            <OGDialogTitle className="truncate text-sm font-semibold" title={artifact.title}>
              {artifact.title}
            </OGDialogTitle>
            <OGDialogDescription className="truncate text-xs">
              {localize('com_ui_exhibit_public_notice', { 0: app })}
            </OGDialogDescription>
          </OGDialogHeader>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          <Content
            key={`${artifact.artifactId}:${artifact.version}`}
            {...artifact}
            shareId={shareId}
          />
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
