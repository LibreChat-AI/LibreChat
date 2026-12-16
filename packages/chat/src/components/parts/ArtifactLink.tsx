import { memo, useEffect } from 'react';
import { cn, Button, useLocalize } from '@librechat/client';
import { AppWindow, FileText, Workflow } from 'lucide-react';
import type { StoredContentPart, TArtifactKind } from 'librechat-data-provider';
import type { ComponentType, NamedExoticComponent } from 'react';
import type { ArtifactWriting, LibraryArtifact } from '../../core/parts/exhibit';
import type { ExhibitPanel } from '../../react/host';
import { ARTIFACT_ROW_NAV_SPACING, ROW_GLYPH_SLOT, TOOL_ROW_CLASSES } from './rows';
import { publishedArtifacts, writingArtifacts } from '../../core/parts/exhibit';
import { useMessagePartsHost } from '../../react/host';

type Kind = {
  Icon: ComponentType<{ className?: string }>;
  label:
    | 'com_ui_artifact_format_html'
    | 'com_ui_artifact_format_react'
    | 'com_ui_artifact_format_diagram'
    | 'com_ui_artifact_format_document';
};

const KINDS: Readonly<Record<TArtifactKind, Kind>> = {
  html: { Icon: AppWindow, label: 'com_ui_artifact_format_html' },
  react: { Icon: AppWindow, label: 'com_ui_artifact_format_react' },
  diagram: { Icon: Workflow, label: 'com_ui_artifact_format_diagram' },
  document: { Icon: FileText, label: 'com_ui_artifact_format_document' },
};

const useNoPanel = (): ExhibitPanel | null => null;

type ArtifactLinkProps = LibraryArtifact & {
  /** Whether the reply it was published in is still being written. */
  isSubmitting: boolean;
};

/** The row that opens an artifact of the library. It stays in view when the calls fold away. */
export const ArtifactLink: NamedExoticComponent<ArtifactLinkProps> = memo(function ArtifactLink({
  artifactId,
  version,
  kind,
  title,
  isSubmitting,
}: ArtifactLinkProps) {
  const localize = useLocalize();
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const panel = useExhibitPanel();
  const offer = panel?.offer;
  /** Rows of earlier replies name earlier versions, and each opens its own. */
  const shown = panel?.current;
  const isShown = shown?.artifactId === artifactId && shown.version === version;
  const { Icon, label } = KINDS[kind];

  useEffect(() => {
    if (isSubmitting) {
      offer?.({ artifactId, version, kind, title });
    }
  }, [artifactId, version, kind, title, isSubmitting, offer]);

  const content = (
    <>
      <span className={cn(ROW_GLYPH_SLOT, 'text-status-info')} aria-hidden="true">
        <Icon className="size-4 shrink-0" />
      </span>
      <span className="min-w-0 truncate font-medium" title={title}>
        {title}
      </span>
      {/* The icon says the same, so in a narrow chat the title gets the room. */}
      <span className="text-text-tertiary ring-border-light text-3xs shrink-0 rounded px-1.5 leading-5 font-medium tracking-wide uppercase ring-1 ring-inset @max-xs:sr-only">
        {localize(label)}
      </span>
      <span className="shrink-0 text-xs font-normal">
        {localize('com_ui_exhibit_version', { 0: String(version) })}
      </span>
    </>
  );
  /** Not a button, and taller than one: the note below says where the artifact can be opened. */
  if (!panel) {
    return (
      <div
        className={cn(
          'text-text-secondary mt-1.5 mb-3 flex flex-wrap items-center gap-x-2.5 text-sm',
          ARTIFACT_ROW_NAV_SPACING,
        )}
      >
        {content}
        <span className="basis-full ps-8.5 text-xs">{localize('com_ui_exhibit_elsewhere')}</span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        TOOL_ROW_CLASSES,
        'group/artifact text-text-secondary mb-3 text-sm',
        ARTIFACT_ROW_NAV_SPACING,
      )}
    >
      <Button
        type="button"
        variant="disclosure"
        aria-expanded={isShown}
        onClick={() => (isShown ? panel.close() : panel.open({ artifactId, version, kind, title }))}
        className="min-w-0 flex-1"
      >
        <span
          className={cn(
            'group-hover/artifact:text-text-primary flex min-w-0 items-center gap-2.5',
            isShown && 'text-text-primary',
          )}
        >
          {content}
          <span className="sr-only">
            {localize(isShown ? 'com_ui_click_to_close' : 'com_ui_artifact_click')}
          </span>
        </span>
      </Button>
    </div>
  );
});

/** Keeps the panel informed of a call that is still writing. Draws nothing: the call's row does. */
export function ArtifactFollower({ callId, args, kind, artifactId }: ArtifactWriting): null {
  const { useExhibitPanel = useNoPanel } = useMessagePartsHost();
  const { follow, settle } = useExhibitPanel() ?? {};
  useEffect(() => {
    follow?.({ callId, args, kind, artifactId });
  }, [follow, callId, args, kind, artifactId]);
  useEffect(() => () => settle?.(callId), [settle, callId]);
  return null;
}

/** A row for each artifact that a fold of calls published, drawn outside of the fold. */
export function ArtifactLinks({
  parts,
  isSubmitting,
}: {
  parts: ReadonlyArray<StoredContentPart | undefined>;
  isSubmitting: boolean;
}): React.JSX.Element[] {
  const links = publishedArtifacts(parts).map((artifact) => (
    <ArtifactLink key={artifact.artifactId} {...artifact} isSubmitting={isSubmitting} />
  ));
  if (!isSubmitting) {
    return links;
  }
  const followers = writingArtifacts(parts).map((writing) => (
    <ArtifactFollower key={writing.callId} {...writing} />
  ));
  return [...links, ...followers];
}
