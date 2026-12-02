import { memo, useLayoutEffect, useMemo, useState } from 'react';
import { useAtom } from 'jotai';
import { Download } from 'lucide-react';
import { NAV_CLEARANCE } from '@librechat/chat/components';
import type { TAttachment, TFile, TAttachmentMetadata } from 'librechat-data-provider';
import useToolArtifactClaim, { isStrictlyNewer, newestToolArtifactFamily } from './claim';
import { fileToArtifact, TOOL_ARTIFACT_TYPES, toolArtifactKey } from '~/utils/artifacts';
import Mermaid from '~/components/Messages/Content/Mermaid/Mermaid';
import { displayFilename } from './attachmentTypes';
import { useAttachmentLink } from './LogLink';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface ToolMermaidArtifactProps {
  attachment: TAttachment;
  text: string;
}

/**
 * Renders a code-execution-produced Mermaid artifact inline until the
 * user opens it in the Artifact panel. The compact card keeps the file
 * available in chat without rendering the same diagram twice.
 *
 * Shares `useToolArtifactClaim` with `ToolArtifactCard` so the same
 * `.mmd` file dedups identically: one card per message (falling back to
 * one card total where no message is known).
 *
 * A diagram remade in a later turn (same file identity, newer
 * `lastUpdateTime`) must still open the newest version from an EARLIER
 * message's card. Every mount offers this instance's own artifact to
 * `newestToolArtifactFamily`, keyed by file identity; the artifact
 * handed to `Mermaid` (which is what gets registered once opened) is
 * upgraded to that newest entry when it's ahead of this instance's own
 * version, while the inline diagram below keeps rendering `text` — this
 * message's own source — unchanged.
 */
const ToolMermaidArtifact = memo(({ attachment, text }: ToolMermaidArtifactProps) => {
  const localize = useLocalize();
  const file = attachment as TFile & TAttachmentMetadata;
  const fileKey = toolArtifactKey(file);
  const { isMyClaim } = useToolArtifactClaim(fileKey);
  /* Once the diagram collapses into its trigger row, that row carries the
   * filename and the download itself, so this header would repeat both
   * beside it. */
  const [isRowMode, setIsRowMode] = useState(false);

  const { handleDownload } = useAttachmentLink({
    href: attachment.filepath ?? '',
    filename: attachment.filename ?? '',
    file_id: file.file_id,
    user: file.user,
    source: file.source,
  });
  const artifact = useMemo(
    () =>
      fileToArtifact({ ...attachment, text }, { preClassifiedType: TOOL_ARTIFACT_TYPES.MERMAID }),
    [attachment, text],
  );
  const [newestArtifact, setNewestArtifact] = useAtom(newestToolArtifactFamily(fileKey));

  useLayoutEffect(() => {
    if (artifact == null) {
      return;
    }
    setNewestArtifact((current) =>
      current == null || isStrictlyNewer(artifact, current) ? artifact : current,
    );
  }, [artifact, setNewestArtifact]);

  if (!isMyClaim) {
    return null;
  }

  const visibleFilename = displayFilename(attachment.filename);
  // Adopt the shared family's entry unless THIS instance's own artifact is
  // strictly newer than it (can't happen once its own mount effect has
  // offered it, but guards the pre-effect render). A tied `lastUpdateTime`
  // is "not strictly newer" in either direction, so every mounted instance
  // converges on whichever version the family already settled on instead
  // of each preferring its own on a tie.
  const registeredArtifact =
    artifact != null && newestArtifact != null && !isStrictlyNewer(artifact, newestArtifact)
      ? newestArtifact
      : artifact;

  return (
    <div className="my-2 flex w-full flex-col gap-1">
      {!isRowMode && (attachment.filename || attachment.filepath) && (
        <div className={cn('flex items-center justify-between gap-2', NAV_CLEARANCE.pad)}>
          {attachment.filename && (
            <div
              className="text-text-secondary text-3xs truncate font-medium tracking-wide uppercase"
              title={visibleFilename}
            >
              {visibleFilename}
            </div>
          )}
          {attachment.filepath && (
            <button
              type="button"
              onClick={handleDownload}
              aria-label={`${localize('com_ui_download')} ${visibleFilename}`}
              title={localize('com_ui_download')}
              className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs',
                'text-text-secondary hover:bg-surface-hover hover:text-text-primary transition-colors',
                'focus-visible:ring-focus-subtle focus-visible:ring-2 focus-visible:outline-hidden',
              )}
            >
              <Download className="size-3" aria-hidden="true" />
              {localize('com_ui_download')}
            </button>
          )}
        </div>
      )}
      {/* `id` is optional on Mermaid; pass only when we have a real file_id
          so the component generates a unique render target on its own. */}
      {file.file_id ? (
        <Mermaid
          id={file.file_id}
          artifact={registeredArtifact ?? undefined}
          onDownload={attachment.filepath ? handleDownload : undefined}
          onRowModeChange={setIsRowMode}
          rowTitle={attachment.filename ? visibleFilename : undefined}
        >
          {text}
        </Mermaid>
      ) : (
        <Mermaid
          artifact={registeredArtifact ?? undefined}
          onDownload={attachment.filepath ? handleDownload : undefined}
          onRowModeChange={setIsRowMode}
          rowTitle={attachment.filename ? visibleFilename : undefined}
        >
          {text}
        </Mermaid>
      )}
    </div>
  );
});

ToolMermaidArtifact.displayName = 'ToolMermaidArtifact';

export default ToolMermaidArtifact;
